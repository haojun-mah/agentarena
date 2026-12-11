import type {
  Span,
  SpanContent,
  SpanStatus,
  SpanUsage,
  Trace,
  TraceIssue,
} from "@agentarena/schema";
import { computeTotals, refreshTrace, stableId, validateSpans } from "@agentarena/schema";
import type { RawBlock, RawRecord, RawToolResultDetail, RawTranscript, RawUsage } from "./raw.js";

/**
 * Claude Code transcript JSONL -> canonical trace.
 *
 * The target model is `packages/schema`: a flat span list parented by `parentId`,
 * projected onto (turn, step, tool) by `buildTurnRows`. Claude Code has no
 * notion of a span, so this file is where its records become one. The mapping
 * rules below are judgement calls and are stated as such:
 *
 * - A **prompt** record (a `user` record whose `message.content` is a string)
 *   opens a `message` span with `attributes.role: "user"`. That is exactly what
 *   `buildTurnRows` looks for, so it becomes the turn header, and its width is
 *   the turn's duration.
 * - An **assistant message** is a *group* of adjacent records sharing
 *   `message.id`, one content block per record. The group becomes one `llm`
 *   span: its start is the instant the request went out (the parent record's
 *   timestamp), its end the last block's timestamp. Counting per record instead
 *   would report 2-3 llm calls per model response and multiply every token total.
 * - A **tool call** is a `tool` span child of the `llm` span that issued it,
 *   starting when the `tool_use` block was persisted and ending when the matching
 *   `tool_result` record was written. Both endpoints are measured, so the width
 *   is the tool's own runtime — not an estimate, and not the model's latency.
 * - A **thinking** block becomes a zero-width `thinking` child of its `llm` span
 *   (no independent timing exists; content is the point).
 * - `attachment`, `file-history-snapshot`, `mode`, `permission-mode`,
 *   `queue-operation`, `ai-title`, `last-prompt`, and `system` records other
 *   than `turn_duration` carry no work. They are counted in `skipped` rather than
 *   dropped silently, because "the adapter ignored it" and "the harness never
 *   wrote it" look identical in a rendered trace.
 *
 * Timing gotchas this file exists to get right:
 *
 * 1. Records are appended in completion order, not start order, and an
 *    `attachment` injected before a prompt can be stamped 1-2ms *earlier* than
 *    the prompt it follows. So a naive "previous record" start is wrong by a few
 *    milliseconds, and a naive "next record" end can be negative. Every span here
 *    starts from a record that precedes it in the conversation and is clamped
 *    against its own end.
 * 2. `usage` is repeated verbatim on every block record of one assistant message
 *    (verified: 119/119 groups identical). Reading it per record multiplies the
 *    bill by the number of blocks. It is read once per `message.id`.
 * 3. `usage.input_tokens` is the *uncached* remainder only — 3 tokens on a
 *    request that actually processed 26k. Mapping it to `SpanUsage.input`
 *    verbatim (as pi's adapter does for its own `input`) keeps totals comparable
 *    across harnesses; the cache counters carry the rest.
 */

/** Recorded in span attributes so a reader can tell which adapter wrote a span. */
export const CLAUDE_CODE_HARNESS = "claude-code" as const;

const MAX_TEXT = 4000;
const MAX_ATTRIBUTE_CHARS = 8000;

/** How a synthetic `user` record that is not a prompt is labelled. */
const INTERRUPT_PREFIX = "[Request interrupted by user";

/**
 * CLI plumbing written as a plain-string user record: `/model`, `/exit`,
 * `!bash` invocations and their stdout, compaction notices. Verified on the real
 * files — 13 of 37 string-content user records are one of these, and treating
 * them as prompts invents turns the human never took (a `/model` switch showed up
 * as a user turn named "user" with the command text as its prompt).
 *
 * A real prompt can contain angle brackets, so only these exact element names
 * count, and only at the very start of the message.
 */
const PLUMBING_PREFIXES = [
  "<local-command-caveat>",
  "<local-command-stdout>",
  "<local-command-stderr>",
  "<command-name>",
  "<command-message>",
  "<command-args>",
  "<bash-input>",
  "<bash-stdout>",
  "<bash-stderr>",
  "<user-prompt-submit-hook>",
];

/** The CLI's own slash/bash plumbing, rather than something the human typed. */
function isPlumbing(text: string): boolean {
  const trimmed = text.trimStart();
  return PLUMBING_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

interface AdapterOptions {
  /** Absolute path the trace came from, if any. */
  file?: string;
  /** Override the trace id (defaults to the session id). */
  traceId?: string;
}

export interface AdaptedTrace {
  trace: Trace;
  /** Records that produced no span, keyed by type/subtype, for debugging. */
  skipped: Record<string, number>;
}

/** One assistant message, assembled from every record that carried its blocks. */
interface MessageGroup {
  messageId: string;
  records: RawRecord[];
  /** Earliest block-record timestamp. */
  start: number;
  /** Latest block-record timestamp. */
  end: number;
  model?: string;
  usage?: RawUsage;
  stopReason?: string;
  blocks: RawBlock[];
  /**
   * Persistence instant of the record each `blocks[i]` came from, parallel to
   * `blocks`. Needed because a message's blocks can live in different records
   * (0.5s apart on real files), and a tool call must start when *its own* block
   * was written — stamping every call in a message with the group's last record
   * collapsed all but the final call of a two-tool message to zero width.
   */
  blockTimes: Array<number | null>;
  /** Set when any record of the group is a synthesized API error. */
  apiError?: string;
}

/** A `tool_use` waiting for its `tool_result`. */
interface OpenCall {
  toolUseId: string;
  name: string;
  input: unknown;
  /** Instant the block was persisted: the earliest the tool could have started. */
  at: number;
  llmSpanId: string;
  turnSpanId: string | null;
}

/**
 * A tool-result record held until the `tool_use` that owns it has been seen.
 *
 * Results are written after the calls, so a single ordered pass would attach
 * every result to a call it has not read yet — and the span would lose both its
 * tool name and its real start instant.
 */
interface PendingResult {
  record: RawRecord;
  block: RawBlock;
  toolUseId: string;
  at: number;
  promptId: string | null;
}

export function adaptTranscript(raw: RawTranscript, options: AdapterOptions = {}): AdaptedTrace {
  const issues: TraceIssue[] = [];
  const skipped: Record<string, number> = {};

  const records = raw.records;
  const byUuid = new Map<string, RawRecord>();
  for (const record of records) {
    if (record.uuid) byUuid.set(record.uuid, record);
  }

  const sessionId =
    firstString(records, (r) => r.sessionId) ??
    (options.file ? basename(options.file).replace(/\.jsonl$/, "") : "unknown");
  const traceIdValue = options.traceId ?? `claude_${safeIdPart(sessionId)}`;

  const cwd = firstString(records, (r) => r.cwd);
  const version = firstString(records, (r) => r.version);
  const gitBranch = firstString(records, (r) => r.gitBranch);
  const entrypoint = firstString(records, (r) => asString(r.entrypoint));
  const title = firstString(records, (r) => (r.type === "ai-title" ? asString(r.aiTitle) : undefined));

  // ---- turn attribution ----------------------------------------------------
  //
  // `promptId` groups a prompt with everything it caused, and it is present on
  // every conversation record in the samples (141/141 user, 249/249 assistant).
  // Where it is missing the parent chain answers, and where that fails the
  // caller falls back to the turn that was open in file order — the transcript is
  // append-only, so that is the turn the record belongs to.
  const promptIdOf = (record: RawRecord | undefined): string | null => {
    if (!record) return null;
    if (record.promptId) return record.promptId;
    const seen = new Set<string>();
    let cursor = record.parentUuid ?? undefined;
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const parent = byUuid.get(cursor);
      if (!parent) return null;
      if (parent.promptId) return parent.promptId;
      cursor = parent.parentUuid ?? undefined;
    }
    return null;
  };

  /**
   * Best lower bound on when the request behind `record` was issued.
   *
   * The nearest conversation record above it is the latest instant the request
   * could have started, and what that record IS decides how much the number
   * means:
   *
   * - a user prompt: the true request instant, so the span is real model latency;
   * - a tool result: the model could not have started before its tool returned,
   *   so the width is the model's own time on the continuation — still real;
   * - an interrupt notice: the turn was dead until the user typed again, and on
   *   this machine that gap ran to 51 minutes, so the width is not latency at
   *   all. The anchor is still returned (it is a valid lower bound) and the
   *   anchor kind is recorded so a reader can tell the three apart.
   *
   * Injected context (`attachment`, `file-history-snapshot`) is written between
   * the prompt and the response and means nothing as a request marker, so the
   * walk skips it.
   */
  const requestAnchor = (
    record: RawRecord,
  ): { at: number | null; kind: "prompt" | "tool-result" | "interrupt" | "notice" | "assistant" | "none" } => {
    const seen = new Set<string>();
    let cursor = record.parentUuid ?? undefined;
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const parent = byUuid.get(cursor);
      if (!parent) break;
      if (parent.type !== "attachment" && parent.type !== "file-history-snapshot") {
        const at = toMillis(parent.timestamp);
        if (isPrompt(parent)) return { at, kind: "prompt" };
        if (toolResultBlocks(parent).length > 0) return { at, kind: "tool-result" };
        const notice = blocksOf(parent)
          .map(textOf)
          .filter((text): text is string => typeof text === "string")
          .join("\n");
        if (notice.startsWith(INTERRUPT_PREFIX)) return { at, kind: "interrupt" };
        if (parent.type === "user") return { at, kind: "notice" };
        if (parent.type === "assistant") return { at, kind: "assistant" };
        return { at, kind: "none" };
      }
      cursor = parent.parentUuid ?? undefined;
    }
    return { at: null, kind: "none" };
  };

  // ---- session bounds -------------------------------------------------------
  let startedAt: number | null = null;
  for (const record of records) {
    const t = toMillis(record.timestamp);
    if (t === null) continue;
    startedAt = startedAt === null ? t : Math.min(startedAt, t);
  }
  const traceStart = startedAt ?? Date.now();
  const firstPrompt = records.find(isPrompt);

  const rootSpan: Span = {
    id: stableId(traceIdValue, "root"),
    traceId: traceIdValue,
    parentId: null,
    kind: "agent",
    name: cwd ? `session · ${basename(cwd)}` : "session",
    start: traceStart,
    end: null,
    status: "ok",
    tags: [`harness:${CLAUDE_CODE_HARNESS}`],
    attributes: {
      harness: CLAUDE_CODE_HARNESS,
      sessionId,
      claudeVersion: version,
      gitBranch,
      entrypoint,
      ...(options.file ? { file: options.file } : {}),
      recordCount: records.length,
      // Kept as a fact about the trace, not a confession: the source field is
      // the primary signal now, and this duplicates it for span-level filtering
      // (the sidebar groups by `source`, a span filter reads attributes).
      harnessLabel: CLAUDE_CODE_HARNESS,
    },
  };

  const spans: Span[] = [rootSpan];
  const spanById = new Map<string, Span>([[rootSpan.id, rootSpan]]);
  const add = (span: Span): void => {
    spans.push(span);
    spanById.set(span.id, span);
  };

  // ---- accumulated state ----------------------------------------------------
  /** promptId -> its turn span (the `message` span that opens the turn). */
  const turnSpans = new Map<string, Span>();
  /** promptId -> latest instant anything in that turn did something. */
  const turnLastEnd = new Map<string, number>();
  const turnDeclared = new Map<
    string,
    { durationMs?: number; messageCount?: number; recordedAt?: number }
  >();
  const turnInterrupted = new Map<string, number>();
  const groups = new Map<string, MessageGroup>();
  const groupOrder: string[] = [];
  const openCalls = new Map<string, OpenCall>();
  const resolvedCalls = new Set<string>();
  const pendingResults: PendingResult[] = [];
  /** promptId of the most recent prompt, for records whose chain is broken. */
  let openPromptId: string | null = null;
  /** llm span id -> promptId, so an unresolved call can find its interrupt. */
  const promptIdByLlmSpan = new Map<string, string | null>();

  let sidechainSpan: Span | null = null;
  let sidechainRecords = 0;
  /** attachment type -> count, published on the root span. */
  const injectedContext: Record<string, number> = {};

  const note = (promptId: string | null, at: number): void => {
    if (!promptId) return;
    turnLastEnd.set(promptId, Math.max(turnLastEnd.get(promptId) ?? at, at));
  };

  // ---- pass 1: prompts, notices, tool calls, results, groups ----------------
  for (const record of records) {
    const type = record.type ?? "unknown";
    const at = toMillis(record.timestamp);

    if (record.isSidechain === true) {
      sidechainRecords += 1;
      if (!sidechainSpan) {
        sidechainSpan = {
          id: stableId(traceIdValue, "sidechain"),
          traceId: traceIdValue,
          parentId: rootSpan.id,
          kind: "custom",
          name: "subagent transcript (unmapped)",
          start: at ?? traceStart,
          end: at ?? traceStart,
          status: "ok",
          attributes: {
            sidechain: true,
            reason: "isSidechain records were seen; their parent edges were not reconstructed",
          },
        };
        add(sidechainSpan);
      }
      sidechainSpan.end = Math.max(sidechainSpan.end ?? traceStart, at ?? sidechainSpan.end ?? traceStart);
    }

    switch (type) {
      case "user": {
        if (at === null) {
          bump(skipped, "user:no-timestamp");
          break;
        }

        if (isPrompt(record)) {
          const pid = record.promptId ?? promptIdOf(record) ?? `prompt_${record.uuid ?? turnSpans.size}`;
          openPromptId = pid;
          if (turnSpans.has(pid)) {
            // A resumed prompt appending to a turn already recorded: keep the
            // first header and count the duplicate instead of emitting two.
            bump(skipped, "user:duplicate-prompt");
            break;
          }
          const text = promptText(record);
          const span: Span = {
            id: stableId(traceIdValue, "turn", pid),
            traceId: traceIdValue,
            parentId: rootSpan.id,
            kind: "message",
            name: "user",
            start: at,
            end: at,
            status: "ok",
            attributes: {
              role: "user",
              promptId: pid,
              promptChars: text?.length ?? 0,
              promptSource: asString(record.promptSource),
              permissionMode: asString(record.permissionMode),
            },
            content: text ? [{ type: "text", text: truncateText(text, MAX_TEXT) }] : [],
          };
          add(span);
          turnSpans.set(pid, span);
          turnLastEnd.set(pid, at);
          break;
        }

        const results = toolResultBlocks(record);
        if (results.length > 0) {
          const pid = promptIdOf(record) ?? openPromptId;
          for (const block of results) {
            pendingResults.push({
              record,
              block,
              toolUseId: asString(block.tool_use_id) ?? "",
              at,
              promptId: pid,
            });
          }
          note(pid, at);
          break;
        }

        // A text-only user record that is not a prompt: the CLI's synthetic
        // notices ("[Request interrupted by user for tool use]") and meta
        // reminders. They are part of the story so they get a span; they must not
        // open a turn, so their role is not "user".
        const notice = blocksOf(record)
          .map(textOf)
          .filter((text): text is string => typeof text === "string" && text.trim() !== "")
          .join("\n");
        if (notice) {
          const interrupted = notice.startsWith(INTERRUPT_PREFIX);
          const plumbing = isPlumbing(notice);
          const pid = promptIdOf(record) ?? openPromptId;
          const turn = pid ? turnSpans.get(pid) : undefined;
          const span: Span = {
            id: stableId(traceIdValue, "notice", record.uuid ?? notice.slice(0, 40)),
            traceId: traceIdValue,
            parentId: (turn ?? rootSpan).id,
            kind: "message",
            name: interrupted ? "interrupt" : "notice",
            start: at,
            end: at,
            status: interrupted ? "cancelled" : "ok",
            attributes: {
              role: interrupted ? "interrupt" : "notice",
              // Only name a turn that exists: plumbing carries a promptId of its
              // own that never became a turn, and pointing at a missing id is a
              // dangling reference in the tree.
              ...(turn ? { promptId: pid } : {}),
              ...(plumbing ? { plumbing: true } : {}),
            },
            content: [{ type: "text", text: truncateText(notice, MAX_TEXT) }],
          };
          add(span);
          if (interrupted && pid) {
            turnInterrupted.set(pid, at);
            note(pid, at);
          }
          break;
        }
        bump(skipped, "user:empty");
        break;
      }

      case "assistant": {
        const message = record.message;
        if (!message) {
          bump(skipped, "assistant:no-message");
          break;
        }
        const messageId = message.id ?? record.uuid ?? `msg_${groupOrder.length}`;
        let group = groups.get(messageId);
        if (!group) {
          group = {
            messageId,
            records: [],
            start: at ?? 0,
            end: at ?? 0,
            ...(message.model ? { model: message.model } : {}),
            ...(message.usage ? { usage: message.usage } : {}),
            ...(message.stop_reason ? { stopReason: message.stop_reason } : {}),
            blocks: [],
            blockTimes: [],
            ...(record.isApiErrorMessage ? { apiError: record.error ?? "api error" } : {}),
          };
          groups.set(messageId, group);
          groupOrder.push(messageId);
        }
        group.records.push(record);
        if (at !== null) {
          group.start = group.start === 0 ? at : Math.min(group.start, at);
          group.end = Math.max(group.end, at);
        }
        // Usage is identical on every block record of the group (119/119), so
        // the first one wins; a disagreement is reported rather than averaged.
        if (!group.usage && message.usage) group.usage = message.usage;
        if (record.isApiErrorMessage) group.apiError = record.error ?? group.apiError ?? "api error";
        for (const block of blocksOf(record)) {
          group.blocks.push(block);
          group.blockTimes.push(at);
        }
        break;
      }

      case "system": {
        if (record.subtype === "turn_duration") {
          const pid = promptIdOf(record) ?? promptIdOf(byUuid.get(record.parentUuid ?? "")) ?? openPromptId;
          if (pid && turnSpans.has(pid)) {
            turnDeclared.set(pid, {
              ...(typeof record.durationMs === "number" ? { durationMs: record.durationMs } : {}),
              ...(typeof record.messageCount === "number" ? { messageCount: record.messageCount } : {}),
              // The record's own timestamp is when the line reached the file, a
              // few ms after the turn ended. It is kept for inspection but does
              // NOT extend the turn: the declared duration is the harness's own
              // measurement of the span, and the write gap is not turn time.
              ...(at !== null ? { recordedAt: at } : {}),
            });
          } else {
            bump(skipped, "system:turn_duration-unattributed");
          }
          break;
        }
        bump(skipped, `system:${record.subtype ?? "?"}`);
        break;
      }

      case "attachment": {
        // Injected context (skill listings, deferred-tool deltas, edit notices)
        // has no duration and no outcome, so it is not a span. It is not nothing
        // either: it shows up in the token counts of the next request, so the
        // types are counted and published on the root span.
        if (at !== null) note(promptIdOf(record) ?? openPromptId, at);
        const kind = asString(record.attachment?.type) ?? "?";
        injectedContext[kind] = (injectedContext[kind] ?? 0) + 1;
        bump(skipped, `attachment:${kind}`);
        break;
      }

      case "ai-title":
      case "last-prompt":
      case "queue-operation":
      case "mode":
      case "permission-mode":
      case "file-history-snapshot":
        bump(skipped, type);
        break;

      default:
        bump(skipped, `unknown:${type}`);
        break;
    }
  }

  // ---- pass 2: assistant groups -> llm spans, thinking children, tool calls --
  for (const messageId of groupOrder) {
    buildAssistantSpan(groups.get(messageId)!);
  }

  // ---- pass 3: tool results, then the calls that never got one -------------
  for (const result of pendingResults) {
    addToolResultSpan(result);
  }

  // A `tool_use` with no result means the turn was interrupted or the process
  // died; the transcript never says which. The span is emitted with no end and a
  // status of `cancelled` when an interrupt notice closed the turn, `running`
  // otherwise — and the ambiguity is stated in an issue rather than invented as
  // a duration.
  for (const call of openCalls.values()) {
    if (resolvedCalls.has(call.toolUseId)) continue;
    const pid = promptIdByLlmSpan.get(call.llmSpanId) ?? null;
    const interruptAt = pid ? turnInterrupted.get(pid) : undefined;
    const span: Span = {
      id: stableId(traceIdValue, "tool", call.toolUseId),
      traceId: traceIdValue,
      parentId: call.llmSpanId,
      kind: "tool",
      name: call.name,
      start: call.at,
      end: interruptAt ?? null,
      status: interruptAt !== undefined ? "cancelled" : "running",
      attributes: {
        toolCallId: call.toolUseId,
        toolName: call.name,
        input: truncateJson(call.input),
        unresolved: true,
      },
      content: [{ type: "toolCall", id: call.toolUseId, name: call.name, arguments: call.input }],
    };
    add(span);
    issues.push({
      code: "missing-timestamp",
      severity: "warning",
      message: `Tool call "${call.name}" (${call.toolUseId}) has no result record; shown ${
        interruptAt !== undefined ? "as cancelled at the interrupt" : "as still running"
      }`,
      spanId: span.id,
    });
  }

  // ---- pass 4: close turns -------------------------------------------------
  //
  // A turn's width is the harness's own `turn_duration` when it wrote one, and
  // the last record the turn caused otherwise. The declared number is kept in
  // attributes beside the derived one because they differ by the file-write gap
  // (tens of ms on real files) and a reader should see both, not trust one.
  for (const [pid, span] of turnSpans) {
    const declared = turnDeclared.get(pid);
    const last = turnLastEnd.get(pid) ?? span.start;
    const declaredEnd = declared?.durationMs !== undefined ? span.start + declared.durationMs : null;
    const end = Math.max(last, declaredEnd ?? last, span.start);
    span.end = end;
    span.attributes = {
      ...span.attributes,
      durationMs: end - span.start,
      ...(declared?.durationMs !== undefined ? { declaredDurationMs: declared.durationMs } : {}),
      ...(declared?.messageCount !== undefined ? { declaredMessageCount: declared.messageCount } : {}),
      ...(turnInterrupted.has(pid) ? { interruptedAt: turnInterrupted.get(pid) } : {}),
    };
    if (turnInterrupted.has(pid)) span.status = "cancelled";
  }

  // ---- root ----------------------------------------------------------------
  let lastTime = traceStart;
  for (const span of spans) {
    if (span.end !== null) lastTime = Math.max(lastTime, span.end);
  }
  rootSpan.end = lastTime;

  if (raw.badLines.length > 0) {
    issues.push({
      code: "missing-timestamp",
      severity: "warning",
      message: `${raw.badLines.length} unparseable line(s) skipped (first at line ${raw.badLines[0]!.line})`,
    });
  }
  if (sidechainRecords > 0 && sidechainSpan) {
    sidechainSpan.attributes = { ...sidechainSpan.attributes, records: sidechainRecords };
    issues.push({
      code: "orphan-span",
      severity: "warning",
      message: `${sidechainRecords} subagent (isSidechain) record(s) were collapsed into one unmapped span`,
      spanId: sidechainSpan.id,
    });
  }
  if (Object.keys(injectedContext).length > 0) {
    rootSpan.attributes = { ...rootSpan.attributes, injectedContext };
  }
  const validated = validateSpans(spans);
  issues.push(...validated.issues);

  const promptSummary = firstPrompt ? promptText(firstPrompt) : undefined;
  const model = firstModel(groups);
  const name =
    title ??
    (promptSummary ? truncateText(promptSummary.replace(/\s+/g, " ").trim(), 120) : undefined) ??
    (cwd ? basename(cwd) : undefined) ??
    `claude session ${sessionId.slice(0, 8)}`;

  const trace: Trace = {
    id: traceIdValue,
    name,
    ...(cwd ? { cwd } : {}),
    ...(model ? { model } : {}),
    ...(model ? { provider: "anthropic" } : {}),
    startedAt: traceStart,
    endedAt: lastTime,
    source: {
      // The harness name now survives the schema and both servers, so the trace
      // says what wrote it instead of saying "unknown" and repeating the name in
      // an attribute. The root span still carries `attributes.harness` and the
      // tag, because those are how a reader filters spans — but `source` is the
      // field the sidebar shows, and it should be the truth.
      harness: CLAUDE_CODE_HARNESS,
      ...(options.file ? { file: options.file } : {}),
      sessionId,
    },
    spans: validated.spans,
    links: [],
    issues,
    totals: computeTotals(validated.spans, traceStart, lastTime),
  };

  return { trace: refreshTrace(trace), skipped };

  // ---- closures over the state above ---------------------------------------

  function addToolResultSpan(result: PendingResult): void {
    const { record, block, toolUseId, at, promptId } = result;
    const call = toolUseId ? openCalls.get(toolUseId) : undefined;
    const detail = record.toolUseResult as RawToolResultDetail | string | undefined;
    const resultText = resultTextOf(block, detail);
    const rejected = typeof detail === "string" && /rejected|doesn't want to proceed/i.test(detail);
    const failed = block.is_error === true && !rejected;
    const startAt = call ? call.at : at;
    const turn = promptId ? turnSpans.get(promptId) : undefined;
    const span: Span = {
      id: stableId(traceIdValue, "tool", toolUseId || record.uuid || String(at)),
      traceId: traceIdValue,
      parentId: call?.llmSpanId ?? turn?.id ?? rootSpan.id,
      kind: "tool",
      name: call?.name ?? "tool",
      start: clampStart(startAt, at),
      end: at,
      status: rejected ? "cancelled" : failed ? "error" : "ok",
      attributes: {
        toolCallId: toolUseId,
        ...(call ? { toolName: call.name, input: truncateJson(call.input) } : {}),
        resultBytes: resultText.length,
        ...toolDetailAttributes(detail),
      },
      content: resultText
        ? [
            {
              type: "toolResult" as const,
              toolCallId: toolUseId,
              toolName: call?.name ?? "tool",
              text: truncateText(resultText, MAX_TEXT),
              isError: block.is_error === true,
            },
          ]
        : [],
      ...(rejected
        ? { errorMessage: "user rejected the tool call" }
        : failed
          ? { errorMessage: firstLine(resultText) ?? "tool failed" }
          : {}),
    };
    add(span);
    if (toolUseId) resolvedCalls.add(toolUseId);
    // The llm span deliberately does NOT grow to cover the tool it called. The
    // harness wrote the response when it wrote it; the minutes spent inside Bash
    // belong to the tool span and to the turn, and stretching the parent makes
    // every llm span overlap the tool that followed it and reports generation
    // time that was really waiting (the pi adapter hit this exact bug: a median
    // 5.7s "llm call" for a 51ms tool).
    note(promptId, at);
  }

  function buildAssistantSpan(group: MessageGroup): void {
    const first = group.records[0]!;
    const pid = promptIdOf(first) ?? first.promptId ?? openPromptId;
    const turn = pid ? turnSpans.get(pid) : undefined;
    const parent = turn ?? sidechainSpan ?? rootSpan;
    const synthetic = group.model === "<synthetic>" || group.apiError !== undefined;
    // A synthesized message is written by the CLI, not answered by a model, so
    // there was no request to measure — its width is the record's own instant.
    const anchor = synthetic ? { at: null, kind: "none" as const } : requestAnchor(first);
    // Start at the anchor. With no anchor at all the only honest instant is when
    // the record was written: anchoring to the turn's start would paint a whole
    // turn as one request, which on a resumed session is tens of minutes wide.
    const start = clampStart(anchor.at ?? group.start, group.start || parent.start);
    const durationMs = Math.max(0, group.end - start);
    const model = synthetic ? undefined : group.model;
    const contentTypes = group.blocks.map((block) => block.type);

    const span: Span = {
      id: stableId(traceIdValue, "llm", group.messageId),
      traceId: traceIdValue,
      parentId: parent.id,
      kind: "llm",
      name: model ?? (synthetic ? "synthetic error" : "llm call"),
      start,
      end: group.end,
      status: group.apiError !== undefined ? "error" : "ok",
      ...(model ? { model } : {}),
      provider: synthetic ? CLAUDE_CODE_HARNESS : "anthropic",
      attributes: {
        requestId: asString(first.requestId),
        messageId: group.messageId,
        stopReason: group.stopReason,
        contentTypes,
        hasToolCalls: contentTypes.includes("tool_use"),
        // A message written as one record per block is a format fact a reader
        // needs to interpret `blockRecords` of 1 vs 3.
        blockRecords: group.records.length,
        // What the start timestamp was measured from: "prompt" is real request
        // latency, "tool-result" is the model's time on a continuation, and
        // "interrupt"/"notice"/"none" are lower bounds, not latencies.
        startAnchor: anchor.kind,
        // Real request latency, recovered as (last block persisted − request
        // issued). The harness writes no separate stream timing, so this is the
        // measured round trip and never an estimate.
        durationMs,
        ...(synthetic ? { synthetic: true, apiError: group.apiError } : {}),
      },
      content: toContent(group.blocks),
      ...(toUsage(group.usage) ? { usage: toUsage(group.usage)! } : {}),
      ...(group.apiError ? { errorMessage: group.apiError } : {}),
    };
    add(span);
    promptIdByLlmSpan.set(span.id, pid);
    if (pid) note(pid, group.end);

    // Thinking blocks: no independent timing exists, so they are zero-width at
    // the message start and carry content only — the same rule as the pi adapter,
    // so a reader comparing the two harnesses sees the same shape.
    for (const [index, block] of group.blocks.entries()) {
      if (block.type !== "thinking") continue;
      const text = thinkingTextOf(block);
      if (!text) continue;
      // Its own record's instant, but never before the request that produced it.
      const at = Math.max(start, group.blockTimes[index] ?? start);
      add({
        id: `${span.id}:thinking:${index}`,
        traceId: traceIdValue,
        parentId: span.id,
        kind: "thinking",
        name: "thinking",
        start: at,
        end: at,
        status: "ok",
        content: [{ type: "thinking", text: truncateText(text, MAX_TEXT) }],
      });
    }

    // Tool calls issued by this message: the span opens at the instant the block
    // was persisted and closes when its result arrives.
    for (const [index, block] of group.blocks.entries()) {
      if (block.type !== "tool_use") continue;
      const toolUseId = asString(block.id);
      if (!toolUseId) {
        bump(skipped, "tool_use:no-id");
        continue;
      }
      openCalls.set(toolUseId, {
        toolUseId,
        name: asString(block.name) ?? "tool",
        input: block.input,
        // This block's own record, not the message's last one: with two calls in
        // one message the earlier call's tool time lives between the two records.
        at: group.blockTimes[index] ?? group.end,
        llmSpanId: span.id,
        turnSpanId: turn?.id ?? null,
      });
    }
  }
}

// ---- record predicates and extractors ---------------------------------------

/**
 * A prompt is a user record whose content is a plain string that is not CLI
 * plumbing. Tool results have array content, so they are excluded too; the
 * string test alone would still let `/model` through as a turn.
 */
function isPrompt(record: RawRecord): boolean {
  if (record.type !== "user" || typeof record.message?.content !== "string") return false;
  return !isPlumbing(record.message.content);
}

function promptText(record: RawRecord): string | undefined {
  const content = record.message?.content;
  return typeof content === "string" ? content : undefined;
}

function blocksOf(record: RawRecord): RawBlock[] {
  const content = record.message?.content;
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? (content as RawBlock[]) : [];
}

function toolResultBlocks(record: RawRecord): RawBlock[] {
  return blocksOf(record).filter((block) => block.type === "tool_result");
}

function textOf(block: RawBlock): string | undefined {
  if (typeof block.text === "string") return block.text;
  const thinking = (block as { thinking?: unknown }).thinking;
  return typeof thinking === "string" ? thinking : undefined;
}

function thinkingTextOf(block: RawBlock): string {
  const thinking = (block as { thinking?: unknown }).thinking;
  if (typeof thinking === "string") return thinking;
  return typeof block.text === "string" ? block.text : "";
}

/**
 * The text of a tool result.
 *
 * `message.content` is a plain string on every real sample (101/101), so the
 * block is authoritative. The structured `toolUseResult` beside it is richer but
 * not always text — for Bash it holds stdout/stderr, and for a rejected call the
 * whole field is the string "User rejected tool use" — so it is used only when
 * the block itself carries nothing.
 */
function resultTextOf(block: RawBlock, detail: RawToolResultDetail | string | undefined): string {
  const own = (block as { content?: unknown }).content;
  let text = "";
  if (typeof own === "string") text = own;
  else if (Array.isArray(own)) {
    text = own
      .map((item) =>
        item && typeof item === "object" && typeof (item as { text?: unknown }).text === "string"
          ? (item as { text: string }).text
          : "",
      )
      .filter(Boolean)
      .join("\n");
  }
  if (text.trim() !== "") return text;
  if (typeof detail === "string") return detail;
  if (detail && typeof detail === "object") {
    if (typeof detail.content === "string") return detail.content;
    const parts = [detail.stdout, detail.stderr].filter(
      (part): part is string => typeof part === "string" && part.trim() !== "",
    );
    return parts.join("\n");
  }
  return text;
}

/** Structured tool output, flattened to the few names that mean the same thing. */
function toolDetailAttributes(detail: RawToolResultDetail | string | undefined): Record<string, unknown> {
  if (!detail || typeof detail !== "object") {
    return typeof detail === "string" ? { resultDetail: detail } : {};
  }
  const out: Record<string, unknown> = {};
  if (typeof detail.interrupted === "boolean") out.interrupted = detail.interrupted;
  if (typeof detail.isImage === "boolean") out.isImage = detail.isImage;
  if (typeof detail.noOutputExpected === "boolean") out.noOutputExpected = detail.noOutputExpected;
  const code = asString(detail.returnCodeInterpretation);
  if (code) out.returnCode = code;
  const filePath = asString(detail.filePath) ?? asString(detail.file?.filePath);
  if (filePath) out.filePath = filePath;
  if (typeof detail.persistedOutputPath === "string") out.persistedOutputPath = detail.persistedOutputPath;
  if (typeof detail.persistedOutputSize === "number") out.persistedOutputBytes = detail.persistedOutputSize;
  return out;
}

function toContent(blocks: readonly RawBlock[]): SpanContent[] {
  const out: SpanContent[] = [];
  for (const block of blocks) {
    switch (block.type) {
      case "text": {
        const text = typeof block.text === "string" ? block.text : "";
        if (text) out.push({ type: "text", text: truncateText(text, MAX_TEXT) });
        break;
      }
      case "thinking": {
        const text = thinkingTextOf(block);
        if (text) out.push({ type: "thinking", text: truncateText(text, MAX_TEXT) });
        break;
      }
      case "tool_use": {
        out.push({
          type: "toolCall",
          id: asString(block.id) ?? "",
          name: asString(block.name) ?? "tool",
          arguments: block.input,
        });
        break;
      }
      case "tool_result": {
        out.push({
          type: "toolResult",
          toolCallId: asString(block.tool_use_id) ?? "",
          toolName: "tool",
          text: truncateText(resultTextOf(block, undefined), MAX_TEXT),
          isError: block.is_error === true,
        });
        break;
      }
      case "image": {
        out.push({
          type: "image",
          mimeType: asString((block as { source?: { media_type?: unknown } }).source?.media_type) ?? "image/png",
        });
        break;
      }
      default:
        out.push({ type: "json", value: truncateJson(block) });
    }
  }
  return out;
}

/**
 * Token counters -> `SpanUsage`.
 *
 * `input_tokens` is the *uncached* remainder of the prompt; the two cache
 * counters describe the rest of it. `SpanUsage.input` in this repo means the
 * fresh prompt tokens (pi's adapter maps its own `input` there, also uncached),
 * so the mapping is one-to-one and totals stay comparable across harnesses:
 *
 *   input      <- input_tokens                  (fresh prompt tokens)
 *   output     <- output_tokens
 *   cacheRead  <- cache_read_input_tokens
 *   cacheWrite <- cache_creation_input_tokens
 *   totalTokens = input + output + cacheRead + cacheWrite
 *
 * The consequence is worth stating: a request showing `input: 3` beside
 * `cacheRead: 11658` processed ~26k tokens, not 3. Summing `input` alone
 * undercounts by two orders of magnitude.
 */
function toUsage(usage: RawUsage | undefined): SpanUsage | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const num = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) ? value : undefined;
  const input = num(usage.input_tokens);
  const output = num(usage.output_tokens);
  const cacheRead = num(usage.cache_read_input_tokens);
  const cacheWrite = num(usage.cache_creation_input_tokens);
  const out: SpanUsage = {};
  if (input !== undefined) out.input = input;
  if (output !== undefined) out.output = output;
  if (cacheRead !== undefined) out.cacheRead = cacheRead;
  if (cacheWrite !== undefined) out.cacheWrite = cacheWrite;
  const total = (input ?? 0) + (output ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
  if (total > 0) out.totalTokens = total;
  return Object.keys(out).length > 0 ? out : undefined;
}

// ---- small helpers ----------------------------------------------------------

function firstModel(groups: ReadonlyMap<string, MessageGroup>): string | undefined {
  for (const group of groups.values()) {
    if (group.model && group.model !== "<synthetic>") return group.model;
  }
  return undefined;
}

function firstString(
  records: readonly RawRecord[],
  pick: (record: RawRecord) => string | undefined,
): string | undefined {
  for (const record of records) {
    const value = pick(record);
    if (typeof value === "string" && value !== "") return value;
  }
  return undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function firstLine(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const line = text.split("\n").find((candidate) => candidate.trim() !== "");
  return line ? line.slice(0, 500) : undefined;
}

function basename(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? path;
}

/** Trace ids become file names, so keep them inside the server's `safe_name`. */
export function safeIdPart(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "unknown";
}

function toMillis(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function truncateText(text: string | undefined, max: number): string {
  if (!text) return "";
  return text.length <= max ? text : `${text.slice(0, max)}\n…[${text.length - max} chars truncated]`;
}

function truncateJson(value: unknown): unknown {
  if (value === undefined) return undefined;
  try {
    const text = JSON.stringify(value);
    if (text === undefined) return undefined;
    if (text.length <= MAX_ATTRIBUTE_CHARS) return value;
    return `${text.slice(0, MAX_ATTRIBUTE_CHARS)}…[truncated]`;
  } catch {
    return "[unserializable]";
  }
}

function clampStart(start: number, fallback: number): number {
  if (!Number.isFinite(start) || start <= 0) return fallback;
  if (!Number.isFinite(fallback) || fallback <= 0) return start;
  return Math.min(start, fallback);
}

function bump(counter: Record<string, number>, key: string): void {
  counter[key] = (counter[key] ?? 0) + 1;
}

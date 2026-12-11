import type {
  Span,
  SpanContent,
  SpanStatus,
  SpanUsage,
  Trace,
  TraceIssue,
} from "@agentarena/schema";
import { computeTotals, refreshTrace, stableId, validateSpans } from "@agentarena/schema";
import type {
  RawContentBlock,
  RawEntry,
  RawMessage,
  RawSession,
  RawSessionHeader,
  RawUsage,
} from "./raw.js";

/**
 * pi session JSONL -> canonical trace.
 *
 * Mapping rules (documented because they are judgement calls):
 *
 * - One root `agent` span covers the session.
 * - Conversation entries map 1:1 onto spans, parented by their `parentId`
 *   entry, so branches and compactions keep their real structure.
 * - An assistant message becomes an `llm` span. Its thinking/text blocks become
 *   child spans (they have no independent timing, so they are zero-width at the
 *   message start and carry content only).
 * - A tool result becomes a `tool` span child of the assistant message that
 *   requested it, starting at that message's timestamp. Its duration is
 *   therefore "time from response to result", which is the tool's own latency
 *   plus scheduling — never negative, because the adapter clamps it.
 * - Nested tool calls (subagents) become children of the tool span.
 */

export const PI_HARNESS = "pi" as const;

const MAX_TEXT = 4000;
const MAX_ATTRIBUTE_CHARS = 8000;

export function parseSessionText(text: string): RawSession {
  const entries: RawEntry[] = [];
  const badLines: Array<{ line: number; text: string }> = [];
  let header: RawSessionHeader | null = null;

  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      badLines.push({ line: i + 1, text: line.slice(0, 500) });
      continue;
    }
    if (!parsed || typeof parsed !== "object") {
      badLines.push({ line: i + 1, text: line.slice(0, 500) });
      continue;
    }
    const entry = parsed as { type?: string; [key: string]: unknown };
    if (entry.type === "session" && header === null) {
      header = parsed as RawSessionHeader;
      continue;
    }
    entries.push(parsed as RawEntry);
  }

  return { header, entries, badLines };
}

interface AdapterOptions {
  /** Absolute path the trace came from, if any. */
  file?: string;
  /** Override the trace id (defaults to the session id or a content hash). */
  traceId?: string;
  /** Cap spans folded under one node; extras are counted in `droppedChildren`. */
  maxSpans?: number;
}

export interface AdaptedTrace {
  trace: Trace;
  /** Entries that produced no span, keyed by entry type, for debugging adapters. */
  skipped: Record<string, number>;
}

export function adaptSession(raw: RawSession, options: AdapterOptions = {}): AdaptedTrace {
  const issues: TraceIssue[] = [];
  const skipped: Record<string, number> = {};

  const sessionId = raw.header?.id ?? "unknown";
  const traceIdValue = options.traceId ?? `pi_${sessionId}`;
  const startedAt = toMillis(raw.header?.timestamp) ?? firstEntryTime(raw.entries) ?? Date.now();

  const spanById = new Map<string, Span>();
  const entrySpanId = new Map<string, string>();
  const toolCallOwners = new Map<string, { spanId: string; message: RawMessage; args?: unknown }>();
  const allSpans: Span[] = [];

  let currentName = raw.header?.name ?? undefined;
  let currentModel: { provider?: string; model?: string } = {};
  let lastLeafId: string | null = raw.entries.at(-1)?.id ?? null;
  /** Timestamp of the previous conversation message, used as an LLM latency hint. */
  let previousMessageTime: number | null = null;

  // Version 1 files have no parent ids; chain them so the tree is not a star.
  // Infer from the entries too, so a missing/older header cannot silently turn a
  // tree session into a chain.
  const linear =
    (raw.header?.version ?? 1) < 2 &&
    !raw.entries.some((e) => "parentId" in e && typeof e.parentId === "string");
  let previousEntryId: string | null = null;

  const rootSpan: Span = {
    id: stableId(traceIdValue, "root"),
    traceId: traceIdValue,
    parentId: null,
    kind: "agent",
    name: raw.header?.cwd ? `session · ${basename(raw.header.cwd)}` : "session",
    start: startedAt,
    end: null,
    status: "ok",
    attributes: {
      sessionId,
      piVersion: raw.header?.piVersion,
      sessionVersion: raw.header?.version,
      file: options.file,
      entryCount: raw.entries.length,
    },
  };
  spanById.set(rootSpan.id, rootSpan);
  allSpans.push(rootSpan);

  /**
   * When the request that produced this entry was issued.
   *
   * Session files carry two clocks, and mixing them silently breaks latency:
   *
   *   entry.timestamp   ISO, written when the entry was PERSISTED. For an
   *                     assistant message this is when the response ARRIVED.
   *   message.timestamp epoch ms, written when the message object was CREATED.
   *                     For an assistant message this is when the request started.
   *
   * So an assistant entry's own `message.timestamp` already replaces the "request
   * start" marker; its parent's ENTRY timestamp is when the parent finished.
   * Using the parent's message timestamp instead would start the span at the
   * parent's own creation, which for a chained user/toolResult entry is the same
   * instant and collapses the duration to clock skew (~30ms).
   */
  const requestTimeFor = (entry: RawEntry): number | null => {
    const parentId = entry.parentId;
    if (!parentId) return null;
    const parentEntry = raw.entries.find((candidate) => candidate.id === parentId);
    if (!parentEntry) return null;
    return entryTime(parentEntry) || null;
  };

  const resolveParentSpan = (entry: RawEntry): Span => {
    if (linear) {
      const prev = previousEntryId ? entrySpanId.get(previousEntryId) : undefined;
      return prev ? (spanById.get(prev) ?? rootSpan) : rootSpan;
    }
    const parentEntryId = entry.parentId ?? null;
    if (parentEntryId) {
      const spanId = entrySpanId.get(parentEntryId);
      if (spanId) {
        const span = spanById.get(spanId);
        if (span) return span;
      } else {
        issues.push({
          code: "orphan-span",
          severity: "warning",
          message: `Entry "${entry.id ?? "?"}" references unseen parent "${parentEntryId}"`,
        });
      }
    }
    return rootSpan;
  };

  for (const entry of raw.entries) {
    const entryTimestamp = entryTime(entry);
    const parent = resolveParentSpan(entry);

    switch (entry.type) {
      case "message": {
        const message = entry.message;
        if (!message) {
          bump(skipped, "message:empty");
          break;
        }
        const role = message.role ?? "unknown";
        if (role === "system") {
          bump(skipped, "message:system");
          break;
        }

        if (role === "assistant") {
          const span = assistantSpan({
            entry,
            message,
            traceId: traceIdValue,
            parent,
            at: entryTimestamp,
            // pi stamps an assistant message when the response lands, and the
            // parent entry (user message / tool result) when the request went
            // out. That gap IS the LLM latency — the only real timing that
            // session files preserve.
            requestAt: requestTimeFor(entry) ?? entryTimestamp,
            model: currentModel,
            latencyHintMs: previousMessageTime !== null ? entryTimestamp - previousMessageTime : undefined,
          });
          addSpan(span);
          registerBlocks(span, message);
          break;
        }

        if (role === "toolResult") {
          const toolName = message.toolName ?? "tool";
          const callId = message.toolCallId ?? undefined;
          const owner = callId ? toolCallOwners.get(callId) : undefined;
          // A toolResult carries its own `durationMs` -- how long the tool
          // actually ran -- so the span can be placed by working back from the
          // result. The old fallback (the owning assistant message's request
          // instant) gave a tool span the model's whole generation time on top:
          // every tool span of a real 1,019-tool session overlapped its llm
          // parent, and the median tool read 5.7s for a 51ms tool. The fallback
          // stays for files recorded before the field existed.
          const declaredMs = typeof message.durationMs === "number" && message.durationMs >= 0
            ? message.durationMs
            : undefined;
          const startAt = declaredMs !== undefined
            ? entryTimestamp - declaredMs
            : owner ? (owner.message.timestamp ?? entryTimestamp) : entryTimestamp;
          const span: Span = {
            id: spanIdFor(entry, traceIdValue, "tool"),
            traceId: traceIdValue,
            parentId: (owner ? spanById.get(owner.spanId) : parent)?.id ?? parent.id,
            kind: "tool",
            name: toolName,
            start: clampStart(startAt, entryTimestamp),
            end: entryTimestamp,
            status: message.isError ? "error" : "ok",
            ...(message.isError
              ? { errorMessage: firstText(message.content)?.slice(0, 500) ?? "tool failed" }
              : {}),
            attributes: {
              toolCallId: callId,
              input: truncateJson(owner?.args),
              resultDetails: summarizeDetails(message.details),
              resultBytes: byteLengthOf(message.content),
              // Keep the declared duration next to the derived width so a reader
              // can tell a measured span from an estimated one.
              ...(declaredMs !== undefined ? { durationMs: declaredMs } : {}),
            },
            content: toContent(message.content),
          };
          addSpan(span);
          addNestedCalls(span, message);
          break;
        }

        if (role === "bashExecution") {
          const span: Span = {
            id: spanIdFor(entry, traceIdValue, "bash"),
            traceId: traceIdValue,
            parentId: parent.id,
            kind: "tool",
            name: "bash (user)",
            start: entryTimestamp,
            end: entryTimestamp,
            status: message.cancelled ? "cancelled" : (message.exitCode ?? 0) === 0 ? "ok" : "error",
            attributes: {
              command: truncateText(message.command, 2000),
              exitCode: message.exitCode,
              truncated: message.truncated,
              origin: "user-bash",
            },
            content: message.output ? [{ type: "text", text: truncateText(message.output, MAX_TEXT) }] : [],
          };
          addSpan(span);
          break;
        }

        // user, custom, compactionSummary, branchSummary: plain message spans.
        const label =
          role === "user"
            ? "user"
            : role === "custom"
              ? `custom · ${message.customType ?? "unknown"}`
              : role === "compactionSummary"
                ? "compaction summary"
                : role === "branchSummary"
                  ? "branch summary"
                  : role;
        const span: Span = {
          id: spanIdFor(entry, traceIdValue, "msg"),
          traceId: traceIdValue,
          parentId: parent.id,
          kind: "message",
          name: label,
          start: entryTimestamp,
          end: entryTimestamp,
          status: "ok",
          attributes: { role, customType: message.customType },
          content:
            role === "compactionSummary" || role === "branchSummary"
              ? [{ type: "text", text: truncateText(message.summary ?? "", MAX_TEXT) }]
              : toContent(message.content),
          ...(typeof message.tokensBefore === "number" ? { tags: [`tokens:${message.tokensBefore}`] } : {}),
        };
        addSpan(span);
        previousMessageTime = entryTimestamp;
        break;
      }

      case "compaction": {
        const span: Span = {
          id: spanIdFor(entry, traceIdValue, "compact"),
          traceId: traceIdValue,
          parentId: parent.id,
          kind: "custom",
          name: "compaction",
          start: entryTimestamp,
          end: entryTimestamp,
          status: "ok",
          attributes: {
            firstKeptEntryId: entry.firstKeptEntryId,
            tokensBefore: entry.tokensBefore,
            fromHook: entry.fromHook,
            summary: truncateText(entry.summary, MAX_TEXT),
          },
          usage: toUsage(entry.usage),
        };
        addSpan(span);
        break;
      }

      case "branch_summary": {
        addSpan({
          id: spanIdFor(entry, traceIdValue, "branch"),
          traceId: traceIdValue,
          parentId: parent.id,
          kind: "custom",
          name: "branch summary",
          start: entryTimestamp,
          end: entryTimestamp,
          status: "ok",
          attributes: {
            fromId: entry.fromId,
            summary: truncateText(entry.summary, MAX_TEXT),
          },
          usage: toUsage(entry.usage),
        });
        break;
      }

      case "model_change": {
        currentModel = { provider: entry.provider, model: entry.modelId };
        addSpan({
          id: spanIdFor(entry, traceIdValue, "model"),
          traceId: traceIdValue,
          parentId: parent.id,
          kind: "custom",
          name: `model · ${entry.modelId ?? "unknown"}`,
          start: entryTimestamp,
          end: entryTimestamp,
          status: "ok",
          attributes: { provider: entry.provider, modelId: entry.modelId },
        });
        break;
      }

      case "thinking_level_change": {
        addSpan({
          id: spanIdFor(entry, traceIdValue, "think"),
          traceId: traceIdValue,
          parentId: parent.id,
          kind: "custom",
          name: `thinking · ${entry.thinkingLevel ?? "?"}`,
          start: entryTimestamp,
          end: entryTimestamp,
          status: "ok",
          attributes: { thinkingLevel: entry.thinkingLevel },
        });
        break;
      }

      case "session_info": {
        if (entry.name) currentName = entry.name;
        bump(skipped, "session_info");
        break;
      }

      case "label": {
        if (entry.targetId && entry.label) {
          const target = allSpans.find((s) => s.id === entrySpanId.get(entry.targetId!));
          if (target) target.tags = [...(target.tags ?? []), `label:${entry.label}`];
        }
        bump(skipped, "label");
        break;
      }

      case "context_edit":
      case "usage":
      case "custom": {
        bump(skipped, entry.type);
        break;
      }

      default: {
        bump(skipped, `unknown:${String((entry as { type?: string }).type)}`);
        break;
      }
    }

    previousEntryId = entry.id ?? previousEntryId;

    function addSpan(span: Span) {
      allSpans.push(span);
      spanById.set(span.id, span);
      if (entry.id) entrySpanId.set(entry.id, span.id);
      if (entry.id) lastLeafId = entry.id;
    }

    function registerBlocks(span: Span, message: RawMessage) {
      for (const block of blocks(message.content)) {
        if (block.type === "toolCall") {
          const call = block as { id?: string; name?: string; arguments?: unknown };
          if (call.id) toolCallOwners.set(call.id, { spanId: span.id, message, args: call.arguments });
          span.attributes = {
            ...span.attributes,
            [`toolCall:${call.name ?? "tool"}`]: truncateJson(call.arguments),
          };
        }
        if (block.type === "thinking") {
          const text = (block as { text?: string }).text ?? "";
          allSpans.push({
            id: `${span.id}:thinking:${allSpans.length}`,
            traceId: traceIdValue,
            parentId: span.id,
            kind: "thinking",
            name: "thinking",
            start: span.start,
            end: span.start,
            status: "ok",
            content: [{ type: "thinking", text: truncateText(text, MAX_TEXT) }],
          });
        }
      }
    }

    function addNestedCalls(span: Span, message: RawMessage) {
      const calls = message.nestedCalls?.calls ?? [];
      for (const call of calls) {
        allSpans.push({
          id: `${span.id}:nested:${call.id ?? allSpans.length}`,
          traceId: traceIdValue,
          parentId: span.id,
          kind: "tool",
          name: call.name ?? "nested tool",
          start: span.start,
          end: span.start + (call.durationMs ?? 0),
          status: call.status === "error" ? "error" : call.status === "unfinished" ? "running" : "ok",
          attributes: { nested: true, input: truncateJson(call.arguments) },
          ...(call.error ? { errorMessage: call.error } : {}),
        });
      }
    }
  }

  // An empty session still needs a usable (zero-width) root.
  let lastTime = startedAt;
  for (const span of allSpans) {
    if (span.end !== null) lastTime = Math.max(lastTime, span.end);
  }
  rootSpan.end = lastTime;

  const validated = validateSpans(allSpans);
  issues.push(...validated.issues);

  if (raw.badLines.length > 0) {
    issues.push({
      code: "missing-timestamp",
      severity: "warning",
      message: `${raw.badLines.length} unparseable line(s) skipped (first at line ${raw.badLines[0]!.line})`,
    });
  }

  const name =
    currentName ??
    firstUserText(raw.entries) ??
    (raw.header?.cwd ? basename(raw.header.cwd) : undefined) ??
    `session ${sessionId.slice(0, 8)}`;

  const trace: Trace = {
    id: traceIdValue,
    name,
    ...(raw.header?.cwd ? { cwd: raw.header.cwd } : {}),
    ...(currentModel.model ? { model: currentModel.model } : {}),
    ...(currentModel.provider ? { provider: currentModel.provider } : {}),
    startedAt,
    endedAt: lastTime,
    source: {
      harness: PI_HARNESS,
      ...(options.file ? { file: options.file } : {}),
      sessionId,
    },
    spans: validated.spans,
    links: [],
    issues,
    totals: computeTotals(validated.spans, startedAt, lastTime),
  };

  return { trace: refreshTrace(trace), skipped };
}

function assistantSpan(args: {
  entry: RawEntry;
  message: RawMessage;
  traceId: string;
  parent: Span;
  at: number;
  /** Timestamp of the entry that triggered this request (the parent entry). */
  requestAt: number;
  model: { provider?: string; model?: string };
  latencyHintMs?: number;
}): Span {
  const { entry, message, traceId: tid, parent, at, requestAt, model, latencyHintMs } = args;
  const start = clampStart(requestAt, at);
  const durationMs = Math.max(0, at - start);
  const provider = message.provider ?? model.provider;
  const modelId = message.responseModel ?? message.model ?? model.model;
  const hasToolCalls = blocks(message.content).some((b) => b.type === "toolCall");
  const status: SpanStatus =
    message.stopReason === "error"
      ? "error"
      : message.stopReason === "aborted"
        ? "cancelled"
        : message.stopReason === "pending"
          ? "running"
          : "ok";

  return {
    id: spanIdFor(entry, tid, "llm"),
    traceId: tid,
    parentId: parent.id,
    kind: "llm",
    name: modelId ? `${modelId}` : "llm call",
    start,
    end: at,
    status,
    ...(modelId ? { model: modelId } : {}),
    ...(provider ? { provider } : {}),
    ...(message.errorMessage ? { errorMessage: message.errorMessage } : {}),
    attributes: {
      api: message.api,
      stopReason: message.stopReason,
      thinkingLevel: message.thinkingLevel,
      hasToolCalls,
      contentTypes: blocks(message.content).map((b) => b.type),
      // Real request latency, recovered as (response timestamp - request
      // timestamp). Exact for non-streaming calls; an upper bound otherwise.
      durationMs,
      // Previous-message delta, kept for comparison with `durationMs`.
      latencyHintMs: latencyHintMs !== undefined && latencyHintMs >= 0 ? latencyHintMs : undefined,
    },
    content: toContent(message.content),
    usage: toUsage(message.usage),
  };
}

/**
 * Session files persist message timestamps but not request/stream timing, so an
 * llm span is a zero-width marker at the response timestamp. Tool spans carry
 * the real durations. `attributes.latencyHintMs` recovers an approximate request
 * latency for charts that need one, and must be labelled as an estimate.
 */
export function spanIdFor(entry: RawEntry, traceId: string, prefix: string): string {
  return stableId(traceId, prefix, entry.id ?? entry.timestamp ?? "anon");
}

/**
 * Timestamp at which an entry became final (persisted).
 *
 * Always the entry-level ISO timestamp. For an assistant message this is when
 * the response arrived; `message.timestamp` is when the request was issued and
 * MUST NOT be used here or LLM spans collapse to zero-width.
 */
function entryTime(entry: RawEntry): number {
  return toMillis(entry.timestamp) ?? 0;
}

/**
 * Timestamp at which the work behind an entry started.
 *
 * For assistant messages pi records `message.timestamp` at request time, so that
 * is the true request start. For everything else the entry is written when it is
 * created, so its entry timestamp is both start and end.
 */
function entryStartTime(entry: RawEntry): number {
  if (entry.type === "message") {
    const ts = entry.message?.timestamp;
    if (typeof ts === "number" && Number.isFinite(ts)) return ts;
  }
  return entryTime(entry);
}

function firstEntryTime(entries: readonly RawEntry[]): number | null {
  for (const entry of entries) {
    const t = entryTime(entry);
    if (t > 0) return t;
  }
  return null;
}

function toMillis(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function blocks(content: RawMessage["content"]): RawContentBlock[] {
  if (!content) return [];
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content : [];
}

function toContent(content: RawMessage["content"]): SpanContent[] {
  const out: SpanContent[] = [];
  for (const block of blocks(content)) {
    switch (block.type) {
      case "text": {
        const text = (block as { text?: string }).text ?? "";
        if (text) out.push({ type: "text", text: truncateText(text, MAX_TEXT) });
        break;
      }
      case "thinking": {
        const text = (block as { text?: string }).text ?? (block as { thinking?: string }).thinking ?? "";
        if (text) out.push({ type: "thinking", text: truncateText(text, MAX_TEXT) });
        break;
      }
      case "toolCall": {
        const call = block as { id?: string; name?: string; arguments?: unknown };
        out.push({
          type: "toolCall",
          id: call.id ?? "",
          name: call.name ?? "tool",
          arguments: call.arguments,
        });
        break;
      }
      case "image": {
        out.push({ type: "image", mimeType: (block as { mimeType?: string }).mimeType ?? "image/png" });
        break;
      }
      default:
        out.push({ type: "json", value: truncateJson(block) });
    }
  }
  return out;
}

function toUsage(usage: RawUsage | undefined): SpanUsage | undefined {
  if (!usage) return undefined;
  const out: SpanUsage = {};
  if (typeof usage.input === "number") out.input = usage.input;
  if (typeof usage.output === "number") out.output = usage.output;
  if (typeof usage.cacheRead === "number") out.cacheRead = usage.cacheRead;
  if (typeof usage.cacheWrite === "number") out.cacheWrite = usage.cacheWrite;
  if (typeof usage.reasoning === "number") out.reasoning = usage.reasoning;
  if (typeof usage.totalTokens === "number") out.totalTokens = usage.totalTokens;
  if (typeof usage.cost?.total === "number") out.cost = usage.cost.total;
  return Object.keys(out).length > 0 ? out : undefined;
}

function firstText(content: RawMessage["content"]): string | undefined {
  for (const block of blocks(content)) {
    if (block.type === "text") {
      const text = (block as { text?: string }).text;
      if (text) return text;
    }
  }
  return undefined;
}

function firstUserText(entries: readonly RawEntry[]): string | undefined {
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    if (entry.message?.role !== "user") continue;
    const text = firstText(entry.message.content);
    if (text) return truncateText(text.replace(/\s+/g, " ").trim(), 120);
  }
  return undefined;
}

function basename(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? path;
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

function summarizeDetails(details: unknown): unknown {
  if (details === undefined) return undefined;
  if (details === null) return null;
  if (typeof details === "object") {
    const keys = Object.keys(details as Record<string, unknown>);
    return { keys: keys.slice(0, 20), byteLength: byteLengthOf(details) };
  }
  return truncateJson(details);
}

function byteLengthOf(value: unknown): number {
  if (value === undefined) return 0;
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
}

function clampStart(start: number, fallback: number): number {
  if (!Number.isFinite(start) || start <= 0) return fallback;
  return Math.min(start, fallback || start);
}

function bump(counter: Record<string, number>, key: string): void {
  counter[key] = (counter[key] ?? 0) + 1;
}

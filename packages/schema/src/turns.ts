import type { Span, SpanKind, Trace } from "./types.js";

/**
 * Turn/step projection over the span tree.
 *
 * The viewer's tree indents `parentId`, and on a long run that chain is over a
 * thousand rows deep — legible neither as a tree nor as a scroll. This projects
 * the same spans onto `(turn, step)`: a turn is one user prompt and everything it
 * caused, a step is one assistant message (one llm span) and the tool calls it
 * issued, with parallel calls sharing a step. Depth stays 0..=2 no matter how
 * long the run gets.
 *
 * It works from spans, not from session entries, so it is server-agnostic: the
 * node server and `agentarena --serve` return the same spans, and neither needs
 * a new endpoint for this to render.
 */

export type TurnRowKind = "turn" | "step" | "tool";

export interface TurnRow {
  id: string;
  kind: TurnRowKind;
  /** 0 turn, 1 step, 2 tool. */
  depth: 0 | 1 | 2;
  /** 1-based turn number. */
  turn: number;
  /** 1-based step within the turn; 0 for turn headers. */
  step: number;
  label: string;
  /** Span duration in millis. Never a gap between timestamps. */
  durationMs: number;
  start: number;
  /** True when this tool ran alongside a sibling tool of the same step. */
  parallel: boolean;
  ok: boolean;
  /** Number of steps/tools folded under this row; 0 for leaves. */
  children: number;
}

export interface TurnTotals {
  turns: number;
  steps: number;
  tools: number;
  errors: number;
  /** Wall time inside turns (first start to last end). */
  wallMs: number;
  /** Sum of step durations; parallel tools are counted once each. */
  stepMs: number;
  toolMs: number;
  parallelTools: number;
}

/** Roles that mean "a person typed this", including pi's attachment variant. */
const USER_ROLES = new Set(["user", "user-with-attachments"]);
const isStepKind = (kind: SpanKind): boolean => kind === "llm";

/**
 * Kinds whose spans can open a turn when no explicit user message exists.
 *
 * The Arena runner emits its `input` node as `kind: "message"` without a
 * `role` attribute (`packages/arena/src/runner.ts` `kindOf`), so a role-only
 * test finds no turn headers in an arena trace and the whole projection
 * collapses to zero groups. A message span is a message either way.
 */
const TURN_KINDS = new Set<SpanKind>(["message"]);

/**
 * Project spans into turn/step rows, depth-first in start order.
 *
 * A turn header's `children` counts every row beneath it, so a collapsed turn
 * can still say how much it hides without recomputing.
 */
export function buildTurnRows(spans: readonly Span[]): TurnRow[] {
  if (spans.length === 0) return [];

  // Which span opens a turn. When the trace has explicit user messages they are
  // the authority: the first one opens turn 1 and every later one opens another.
  // When it has none (an arena run, which has no transcript) exactly ONE
  // message-kind span opens turn 1, and the rest stay steps under it. The
  // fallback has to pick one, not all: an LLM output is also a message span, and
  // treating every message as a prompt turns one run into dozens of prompts.
  const firstUser = spans
    .filter((span) => span.kind === "message" && isUserMessage(span))
    .sort((a, b) => a.start - b.start || a.id.localeCompare(b.id))[0];
  const firstMessage = firstUser
    ? undefined
    : spans
        .filter((span) => TURN_KINDS.has(span.kind))
        .sort((a, b) => a.start - b.start || a.id.localeCompare(b.id))[0];
  const opensTurn = (span: Span): boolean =>
    firstUser ? span.kind === "message" && isUserMessage(span) : span.id === firstMessage?.id;

  const ordered = [...spans].sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
  const childrenOf = new Map<string, Span[]>();
  for (const span of ordered) {
    const parent = span.parentId;
    if (parent === null) continue;
    const bucket = childrenOf.get(parent);
    if (bucket) bucket.push(span);
    else childrenOf.set(parent, [span]);
  }

  const rows: TurnRow[] = [];
  let turn = 0;
  let step = 0;
  // Tools arriving before any step still belong to the open turn.
  let openTurn: TurnRow | null = null;
  let openStep: TurnRow | null = null;
  // Every span is emitted exactly once: tools are pushed from their step's
  // walk, so the top-level sweep must skip the ones already claimed. Without
  // this the same tool appears twice and every count doubles.
  const emitted = new Set<string>();

  const walkTool = (span: Span, stepRow: TurnRow | null, siblings: number) => {
    if (emitted.has(span.id)) return;
    emitted.add(span.id);
    const row: TurnRow = {
      id: span.id,
      kind: "tool",
      depth: 2,
      turn,
      step: stepRow?.step ?? 0,
      label: toolLabel(span),
      durationMs: durationOf(span),
      start: span.start,
      parallel: siblings > 1,
      ok: span.status !== "error",
      children: 0,
    };
    rows.push(row);
    if (openTurn) openTurn.children += 1;
    if (stepRow) stepRow.children += 1;
    // Nested calls hang off their tool but stay at depth 2: depth is the thing
    // this projection exists to bound, so it never grows with the run.
    const kids = (childrenOf.get(span.id) ?? []).filter((child) => child.kind === "tool");
    for (const child of kids) walkTool(child, stepRow, kids.length);
  };

  for (const span of ordered) {
    // A turn header is a user message once the trace has one; before that (and
    // in an arena trace, which has none) a message span is the turn's start.
    if (opensTurn(span)) {
      if (emitted.has(span.id)) continue;
      emitted.add(span.id);
      turn += 1;
      step = 0;
      const row: TurnRow = {
        id: span.id,
        kind: "turn",
        depth: 0,
        turn,
        step: 0,
        label: firstLine(span) || `turn ${turn}`,
        durationMs: durationOf(span),
        start: span.start,
        parallel: false,
        ok: true,
        children: 0,
      };
      rows.push(row);
      openTurn = row;
      openStep = null;
      continue;
    }

    if (isStepKind(span.kind)) {
      if (emitted.has(span.id)) continue;
      emitted.add(span.id);
      // A step before the first prompt is still work; count it under turn 0 so
      // it is visible rather than dropped.
      step += 1;
      const tools = (childrenOf.get(span.id) ?? []).filter((child) => child.kind === "tool");
      const row: TurnRow = {
        id: span.id,
        kind: "step",
        depth: 1,
        turn,
        step,
        label: stepLabel(span),
        durationMs: durationOf(span),
        start: span.start,
        parallel: false,
        ok: span.status !== "error",
        children: 0,
      };
      rows.push(row);
      if (openTurn) openTurn.children += 1;
      openStep = row;
      for (const tool of tools) walkTool(tool, row, tools.length);
      continue;
    }

    if (span.kind === "tool") {
      // A tool whose parent is not a step (or whose step never appeared) still
      // needs a home, so it hangs under the open step.
      walkTool(span, openStep, 1);
    }
  }
  return rows;
}

/** Aggregate the rows into the numbers a sidebar or header wants. */
export function turnTotals(rows: readonly TurnRow[]): TurnTotals {
  let turns = 0;
  let steps = 0;
  let tools = 0;
  let errors = 0;
  let stepMs = 0;
  let toolMs = 0;
  let parallelTools = 0;
  let first = Number.POSITIVE_INFINITY;
  let last = Number.NEGATIVE_INFINITY;

  for (const row of rows) {
    if (row.kind === "turn") turns += 1;
    if (row.kind === "step") {
      steps += 1;
      stepMs += row.durationMs;
    }
    if (row.kind === "tool") {
      tools += 1;
      toolMs += row.durationMs;
      if (row.parallel) parallelTools += 1;
    }
    if (!row.ok) errors += 1;
    first = Math.min(first, row.start);
    last = Math.max(last, row.start + row.durationMs);
  }

  return {
    turns,
    steps,
    tools,
    errors,
    wallMs: Number.isFinite(first) && last > first ? last - first : 0,
    stepMs,
    toolMs,
    parallelTools,
  };
}

/** Group rows into turns for rendering: one header, then its steps. */
export function groupByTurn(rows: readonly TurnRow[]): Array<{ turn: TurnRow; rows: TurnRow[] }> {
  const out: Array<{ turn: TurnRow; rows: TurnRow[] }> = [];
  let current: { turn: TurnRow; rows: TurnRow[] } | null = null;
  for (const row of rows) {
    if (row.kind === "turn") {
      current = { turn: row, rows: [] };
      out.push(current);
      continue;
    }
    if (!current) {
      // Rows that precede any turn header (a trace with no message span at all,
      // e.g. an imported OTel run) still need a home. Give them a synthetic
      // turn 0 so the pane shows the work instead of a blank canvas behind a
      // "0 turns" strip; `turn: 0` is how the projection already marks
      // pre-prompt work.
      current = {
        turn: {
          id: `turn-0:${row.id}`,
          kind: "turn",
          depth: 0,
          turn: 0,
          step: 0,
          label: "(no user prompt)",
          durationMs: 0,
          start: row.start,
          parallel: false,
          ok: true,
          children: 0,
        },
        rows: [],
      };
      out.push(current);
    }
    current.rows.push(row);
    if (current.turn.turn === 0) {
      current.turn.children += 1;
      if (row.start < current.turn.start) current.turn.start = row.start;
    }
  }
  return out;
}

/**
 * Longest parentId chain in the trace.
 *
 * Exposed so the viewer can say "this is why the tree is unusable" with a
 * number instead of a shrug, and so the projection's benefit is measurable.
 */
export function maxChainDepth(trace: Trace): number {
  const byId = new Map(trace.spans.map((span) => [span.id, span]));
  // Memoise per id. The obvious version walks every span to the root with a
  // fresh Set, which is O(n * depth): 195 ms on a real 1,206-deep session and
  // 24 s on an 8,000-span trace, paid on the main thread whenever a trace opens.
  // Resolving each id once makes it O(n) and changes no result.
  const depthOf = new Map<string, number>();
  let worst = 0;

  const resolve = (startId: string): number => {
    const chain: string[] = [];
    const onChain = new Set<string>();
    let id = startId;
    let depth = 0;
    for (;;) {
      const known = depthOf.get(id);
      if (known !== undefined) {
        depth = known;
        break;
      }
      const span = byId.get(id);
      if (!span) {
        depth = 0;
        break;
      }
      // A root is depth 0; a span whose parent is missing is depth 1.
      if (span.parentId === null) {
        depthOf.set(id, 0);
        depth = 0;
        break;
      }
      if (onChain.has(id)) {
        depth = 0;
        break;
      }
      onChain.add(id);
      chain.push(id);
      const parent = byId.get(span.parentId);
      if (!parent) {
        depth = 0;
        break;
      }
      id = parent.id;
    }
    // `chain` runs leaf → root; fill depths from the root end so every parent
    // is already known when its child is assigned.
    for (let i = chain.length - 1; i >= 0; i--) {
      depth += 1;
      depthOf.set(chain[i]!, depth);
    }
    return depthOf.get(startId) ?? 0;
  };

  for (const span of trace.spans) {
    const depth = resolve(span.id);
    if (depth > worst) worst = depth;
  }
  return worst;
}

function isUserMessage(span: Span): boolean {
  const role = span.attributes?.role;
  return typeof role === "string" && USER_ROLES.has(role);
}

function firstLine(span: Span): string {
  for (const block of span.content ?? []) {
    if (block.type === "text" && typeof block.text === "string" && block.text.trim() !== "") {
      return block.text.trim().split("\n")[0]!.slice(0, 120);
    }
  }
  return span.name;
}

function stepLabel(span: Span): string {
  if (span.model) return span.model;
  const types = span.attributes?.contentTypes;
  if (Array.isArray(types) && types.includes("toolCall")) return "tool call";
  return span.name || "llm call";
}

function toolLabel(span: Span): string {
  const id = span.attributes?.toolCallId;
  return typeof id === "string" && id !== "" ? `${span.name}` : span.name;
}

function durationOf(span: Span): number {
  if (span.end === null) return 0;
  return Math.max(0, span.end - span.start);
}

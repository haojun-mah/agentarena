import type {
  Span,
  SpanKind,
  SpanUsage,
  Trace,
  TraceIssue,
  TraceTotals,
} from "./types.js";
import { EMPTY_TOTALS, isTerminalStatus, SPAN_KINDS, SPAN_STATUSES } from "./types.js";

/**
 * Tree algebra over the flat span list.
 *
 * Every view wants a different projection of the same tree (rows, nodes, edges,
 * flattened timeline). Those projections live here, not in React, so they are
 * testable and reusable by CLI/export paths.
 */

export interface SpanNode {
  span: Span;
  children: SpanNode[];
  depth: number;
}

/**
 * Build the forest. Roots are spans whose parent is null or missing.
 *
 * Both passes are iterative. A trace can be a near-linear chain — a pi session
 * puts every entry under the previous one, so depth grows with run length — and
 * a recursive sort assigned one stack frame per level, which throws
 * `RangeError: Maximum call stack size exceeded` around 6k spans, in the very
 * route that serves the trace to the viewer. The explicit stack below has the
 * same order guarantee (children sorted by start, then id) with no depth limit.
 */
export function buildForest(spans: readonly Span[]): SpanNode[] {
  const byId = new Map<string, SpanNode>();
  for (const span of spans) {
    byId.set(span.id, { span, children: [], depth: 0 });
  }

  const roots: SpanNode[] = [];
  for (const node of byId.values()) {
    const parentId = node.span.parentId;
    const parent = parentId === null ? undefined : byId.get(parentId);
    if (parent) parent.children.push(node);
    else roots.push(node);
  }

  const byStart = (a: SpanNode, b: SpanNode) =>
    a.span.start - b.span.start || a.span.id.localeCompare(b.span.id);
  // Work list of (node, depth) pairs; each pop sorts one node's children and
  // queues them, so every node is visited exactly once and no frame recurses.
  const pending: Array<readonly [SpanNode, number]> = roots.map((node) => [node, 0] as const);
  while (pending.length > 0) {
    const [node, depth] = pending.pop()!;
    node.depth = depth;
    node.children.sort(byStart);
    for (const child of node.children) pending.push([child, depth + 1] as const);
  }
  roots.sort(byStart);
  return roots;
}

/** Depth-first flatten, in start-time order. Iterative for the same reason. */
export function flattenForest(forest: readonly SpanNode[]): SpanNode[] {
  const out: SpanNode[] = [];
  const stack: SpanNode[] = [];
  // Push in reverse so the first queued root (and first child) pops first.
  for (let i = forest.length - 1; i >= 0; i -= 1) stack.push(forest[i]!);
  while (stack.length > 0) {
    const node = stack.pop()!;
    out.push(node);
    for (let i = node.children.length - 1; i >= 0; i -= 1) stack.push(node.children[i]!);
  }
  return out;
}

/**
 * The `[earliest start, latest end]` extent of a span list, or `null` if empty.
 *
 * This is the timeline's horizontal axis, and it has to be a loop rather than
 * `Math.min(...starts)`: a spread argument list is capped by the engine's stack,
 * so a trace of ~130k spans threw `RangeError: Maximum call stack size exceeded`
 * before the timeline could draw — and the timeline is the default view above
 * `LARGE_TRACE_SPANS`, with no error boundary to catch it. The server admits far
 * more than that: `MAX_BODY_BYTES` is 32 MiB, and a span is a few hundred bytes.
 *
 * Open spans (`end === null`) are measured to `openEnd`, so a still-running span
 * does not collapse the axis back to the last closed one.
 */
export function spanExtent(
  spans: readonly Span[],
  openEnd: number,
): { min: number; max: number } | null {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const span of spans) {
    if (span.start < min) min = span.start;
    const end = span.end === null ? openEnd : span.end;
    if (end > max) max = end;
  }
  if (!Number.isFinite(min)) return null;
  return { min, max };
}

export interface TimelineRow {
  span: Span;
  depth: number;
  /** Index of the "lane" (one lane per distinct parent) for Gantt-style rows. */
  lane: number;
}

export function buildTimelineRows(spans: readonly Span[]): TimelineRow[] {
  const forest = buildForest(spans);
  const flat = flattenForest(forest);
  const laneByParent = new Map<string | null, number>();
  let nextLane = 0;
  return flat.map((node) => {
    const key = node.span.parentId;
    let lane = laneByParent.get(key);
    if (lane === undefined) {
      lane = nextLane++;
      laneByParent.set(key, lane);
    }
    return { span: node.span, depth: node.depth, lane };
  });
}

export interface GraphNode {
  id: string;
  span: Span;
  depth: number;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  kind: "child" | "retry" | "handoff" | "reference" | "spawn";
  label?: string;
}

export interface SpanGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

/** Graph projection: parent/child edges plus explicit links, deduplicated. */
export function buildGraph(spans: readonly Span[], links: readonly { from: string; to: string; kind: string; label?: string }[] = []): SpanGraph {
  const flat = flattenForest(buildForest(spans));
  const present = new Set(flat.map((n) => n.span.id));
  const nodes: GraphNode[] = flat.map((n) => ({ id: n.span.id, span: n.span, depth: n.depth }));
  const edges: GraphEdge[] = [];
  const seen = new Set<string>();

  const push = (edge: GraphEdge) => {
    if (seen.has(edge.id)) return;
    seen.add(edge.id);
    edges.push(edge);
  };

  for (const node of flat) {
    if (node.span.parentId && present.has(node.span.parentId)) {
      push({
        id: `e:${node.span.parentId}->${node.span.id}`,
        source: node.span.parentId,
        target: node.span.id,
        kind: "child",
      });
    }
  }

  for (const link of links) {
    if (!present.has(link.from) || !present.has(link.to)) continue;
    push({
      id: `l:${link.kind}:${link.from}->${link.to}`,
      source: link.from,
      target: link.to,
      kind: link.kind as GraphEdge["kind"],
      ...(link.label === undefined ? {} : { label: link.label }),
    });
  }

  return { nodes, edges };
}

/** Fast membership check for a closed union of string literals. */
const KIND_SET: ReadonlySet<string> = new Set(SPAN_KINDS);
const STATUS_SET: ReadonlySet<string> = new Set(SPAN_STATUSES);

/**
 * Validate a raw span list and repair what can be repaired without losing
 * information. Returns the same spans (never mutated) plus issues; consumers
 * decide whether to surface or drop problematic spans.
 */
export function validateSpans(spans: readonly Span[]): { spans: Span[]; issues: TraceIssue[] } {
  const issues: TraceIssue[] = [];
  const seen = new Set<string>();
  const accepted: Span[] = [];

  for (const span of spans) {
    if (seen.has(span.id)) {
      issues.push({
        code: "duplicate-id",
        severity: "error",
        message: `Duplicate span id "${span.id}"`,
        spanId: span.id,
      });
      continue;
    }
    seen.add(span.id);
    accepted.push(span);
  }

  const byId = new Map(accepted.map((s) => [s.id, s]));
  for (const span of accepted) {
    if (span.parentId !== null && !byId.has(span.parentId)) {
      issues.push({
        code: "orphan-span",
        severity: "warning",
        message: `Span "${span.id}" references missing parent "${span.parentId}"`,
        spanId: span.id,
      });
    }
    if (span.end !== null && span.end < span.start) {
      issues.push({
        code: "negative-duration",
        severity: "warning",
        message: `Span "${span.id}" ends before it starts`,
        spanId: span.id,
      });
    }
    if (!Number.isFinite(span.start) || span.start <= 0) {
      issues.push({
        code: "missing-timestamp",
        severity: "warning",
        message: `Span "${span.id}" has no usable start time`,
        spanId: span.id,
      });
    }
    // A kind or status outside the declared unions renders with no colour and no
    // label, because the viewer's lookup tables are keyed by SpanKind/
    // SpanStatus. Report it as a warning and keep the span: the text is still
    // worth reading, and dropping it would hide the reason.
    if (!KIND_SET.has(span.kind)) {
      issues.push({
        code: "unknown-kind",
        severity: "warning",
        message: `Span "${span.id}" has unknown kind "${String(span.kind)}"`,
        spanId: span.id,
      });
    }
    if (!STATUS_SET.has(span.status)) {
      issues.push({
        code: "unknown-status",
        severity: "warning",
        message: `Span "${span.id}" has unknown status "${String(span.status)}"`,
        spanId: span.id,
      });
    }
  }

  const cycle = findCycle(accepted);
  if (cycle) {
    issues.push({
      code: "cycle-detected",
      severity: "error",
      message: `Parent/child cycle detected: ${cycle.join(" -> ")}`,
    });
  }

  if (accepted.length === 0) {
    issues.push({ code: "empty-trace", severity: "warning", message: "Trace contains no spans" });
  }

  return { spans: accepted, issues };
}

function findCycle(spans: readonly Span[]): string[] | null {
  const byId = new Map(spans.map((s) => [s.id, s]));
  const state = new Map<string, 0 | 1 | 2>();
  const indexInStack = new Map<string, number>();

  // Iterative so a deep chain cannot overflow the call stack: the walk follows
  // each span to its parent, and an exported trace can arrive deepest-first (the
  // adapter emits oldest-first, but nothing guarantees the order of a file that
  // was reshaped by another tool). `path` is the walk's own visited list, which
  // is all `stack.slice(at)` needed; `indexInStack` makes that a map lookup
  // instead of an O(depth) scan per reported cycle.
  for (const span of spans) {
    if ((state.get(span.id) ?? 0) === 2) continue;
    const path: string[] = [];
    let cursor: string | null = span.id;
    while (cursor !== null && (state.get(cursor) ?? 0) !== 2) {
      const at = indexInStack.get(cursor);
      if (at !== undefined) {
        return [...path.slice(at), cursor];
      }
      state.set(cursor, 1);
      indexInStack.set(cursor, path.length);
      path.push(cursor);
      cursor = byId.get(cursor)?.parentId ?? null;
    }
    for (const id of path) {
      state.set(id, 2);
      indexInStack.delete(id);
    }
  }
  return null;
}

/**
 * Span kinds that represent actual work rather than an envelope around other
 * spans. `busyMs` unions only these intervals, so a root `agent` span (which by
 * definition covers everything) does not double-count its children, and
 * parallel tool calls contribute wall-clock time instead of their sum.
 */
const WORK_KINDS = new Set<SpanKind>(["llm", "tool", "retrieval", "embedding", "thinking"]);

/**
 * Total length of the union of a set of intervals. Overlapping work (parallel
 * tool calls, an LLM span overlapping its own tool children) must not inflate
 * "busy" time past wall-clock duration.
 */
export function unionDuration(intervals: ReadonlyArray<readonly [number, number]>): number {
  if (intervals.length === 0) return 0;
  const sorted = [...intervals].filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  let total = 0;
  let [curStart, curEnd] = sorted[0] ?? [0, 0];
  for (const [start, end] of sorted.slice(1)) {
    if (start <= curEnd) {
      curEnd = Math.max(curEnd, end);
    } else {
      total += curEnd - curStart;
      curStart = start;
      curEnd = end;
    }
  }
  return total + (curEnd - curStart);
}

/** Roll up usage/error/duration counters across all spans. */
export function computeTotals(
  spans: readonly Span[],
  traceStart?: number,
  traceEnd?: number | null,
): TraceTotals {
  const totals: TraceTotals = { ...EMPTY_TOTALS };
  let minStart = traceStart ?? Number.POSITIVE_INFINITY;
  let maxEnd = traceEnd === null || traceEnd === undefined ? Number.NEGATIVE_INFINITY : traceEnd;
  const workIntervals: Array<readonly [number, number]> = [];

  const addUsage = (usage: SpanUsage | undefined) => {
    if (!usage) return;
    totals.inputTokens += usage.input ?? 0;
    totals.outputTokens += usage.output ?? 0;
    totals.totalTokens += usage.totalTokens ?? (usage.input ?? 0) + (usage.output ?? 0);
    totals.cost += usage.cost ?? 0;
  };

  for (const span of spans) {
    totals.spanCount++;
    if (span.kind === "llm") totals.llmCalls++;
    if (span.kind === "tool") totals.toolCalls++;
    if (span.status === "error") totals.errors++;
    addUsage(span.usage);
    minStart = Math.min(minStart, span.start);
    if (span.end !== null) {
      maxEnd = Math.max(maxEnd, span.end);
      if (WORK_KINDS.has(span.kind)) workIntervals.push([span.start, span.end]);
    }
  }

  totals.busyMs = unionDuration(workIntervals);
  totals.durationMs =
    Number.isFinite(minStart) && Number.isFinite(maxEnd) && maxEnd > minStart ? maxEnd - minStart : 0;
  return totals;
}

/** Recompute derived fields on a trace after spans change. */
export function refreshTrace(trace: Trace): Trace {
  const endedAt =
    trace.endedAt ??
    trace.spans.reduce<number | null>((acc, s) => {
      if (s.end === null) return acc;
      return acc === null ? s.end : Math.max(acc, s.end);
    }, null);
  return {
    ...trace,
    endedAt,
    totals: computeTotals(trace.spans, trace.startedAt, endedAt),
  };
}

/** All ancestors of a span, nearest first. */
export function ancestorsOf(span: Span, byId: ReadonlyMap<string, Span>): Span[] {
  const out: Span[] = [];
  const seen = new Set<string>([span.id]);
  let cursor = span.parentId;
  while (cursor !== null) {
    if (seen.has(cursor)) break;
    seen.add(cursor);
    const parent = byId.get(cursor);
    if (!parent) break;
    out.push(parent);
    cursor = parent.parentId;
  }
  return out;
}

/**
 * Descendants of a span including itself, in flatten order (depth first, children
 * by start time).
 *
 * Both indexes are built once and then used for every hop: resolving a node
 * through `spans.find` inside the walk made this O(n * subtree), which on a
 * 20k-span trace is hundreds of millions of comparisons on the viewer's
 * render path. The walk is iterative because a session that chains every entry
 * under the previous one is deep enough to overflow the call stack in
 * recursion, and children are ordered like `buildForest` so a subtree reads the
 * same as the tree above it. A visited set keeps a corrupt (cyclic) parent
 * chain from looping forever.
 */
export function subtreeOf(spanId: string, spans: readonly Span[]): Span[] {
  const byId = new Map<string, Span>();
  const byParent = new Map<string | null, Span[]>();
  for (const span of spans) {
    byId.set(span.id, span);
    const list = byParent.get(span.parentId);
    if (list) list.push(span);
    else byParent.set(span.parentId, [span]);
  }
  for (const list of byParent.values()) list.sort((a, b) => a.start - b.start);

  const out: Span[] = [];
  const seen = new Set<string>();
  const stack: string[] = [spanId];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    const self = byId.get(id);
    if (!self) continue;
    seen.add(id);
    out.push(self);
    const children = byParent.get(id) ?? [];
    // Reverse push so the stack pops children in start order.
    for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]!.id);
  }
  return out;
}

export function isOpen(span: Span): boolean {
  return span.end === null || !isTerminalStatus(span.status);
}

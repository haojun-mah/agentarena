/**
 * Canonical agent-trace model.
 *
 * A trace is a flat list of spans that form a tree via `parentId`. The model is
 * deliberately transport-agnostic: every adapter (pi sessions, CONNECT-style
 * OTel, arena runs) normalizes into these types, and every view reads only
 * these types. Adding a new agent harness means writing one adapter, not
 * touching the UI.
 */

/** Milliseconds since the Unix epoch. All times are epoch millis, never ISO strings. */
export type Millis = number;

/**
 * Span kinds. The first block matches the OpenTelemetry GenAI semantic
 * conventions so OTel exports round-trip without lossy re-mapping.
 */
export type SpanKind =
  | "agent"
  | "llm"
  | "tool"
  | "retrieval"
  | "embedding"
  | "thinking"
  | "message"
  | "loop"
  | "node"
  | "error"
  | "custom";

export const SPAN_KINDS: readonly SpanKind[] = [
  "agent",
  "llm",
  "tool",
  "retrieval",
  "embedding",
  "thinking",
  "message",
  "loop",
  "node",
  "error",
  "custom",
];

export type SpanStatus = "ok" | "error" | "running" | "pending" | "cancelled";

export const SPAN_STATUSES: readonly SpanStatus[] = [
  "ok",
  "error",
  "running",
  "pending",
  "cancelled",
];

/** Token accounting for a single span. All fields optional; absent means "not reported". */
export interface SpanUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
  totalTokens?: number;
  /** USD cost, total for this span. */
  cost?: number;
}

/** A content block carried by llm/message/tool spans. Mirrors pi's message blocks. */
export type SpanContent =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "toolCall"; id: string; name: string; arguments: unknown }
  | { type: "toolResult"; toolCallId: string; toolName: string; text: string; isError: boolean }
  | { type: "image"; mimeType: string; byteLength?: number }
  | { type: "json"; value: unknown };

/** One unit of work. Spans nest; the root spans have `parentId === null`. */
export interface Span {
  id: string;
  traceId: string;
  parentId: string | null;
  kind: SpanKind;
  /** Short human label, e.g. tool name, model id, node title. */
  name: string;
  start: Millis;
  /** `null` while the span is still open (status "running"). */
  end: Millis | null;
  status: SpanStatus;
  /** Arbitrary structured detail; adapters put raw payloads here. */
  attributes?: Record<string, unknown>;
  /** Ordered content blocks, for llm/message/tool spans. */
  content?: SpanContent[];
  usage?: SpanUsage;
  /** Model identifier, when the span represents an LLM call. */
  model?: string;
  provider?: string;
  /** Free-form tags used for filtering (e.g. "parallel", "arena:node3"). */
  tags?: string[];
  /** Error message when status is "error". */
  errorMessage?: string;
  /** How many child spans were dropped/folded by an adapter. */
  droppedChildren?: number;
}

/** A hard link between two spans that is not a parent/child edge (e.g. retry, handoff). */
export interface SpanLink {
  from: string;
  to: string;
  kind: "retry" | "handoff" | "reference" | "spawn";
  label?: string;
}

export interface TraceSource {
  /**
   * Which harness or system produced this trace.
   *
   * A *validated* string rather than a closed union. The union was honest while
   * `pi` was the only recorder, but every new adapter is a new member and a new
   * schema release, and the Rust server keeps its own copy of the list — so a
   * trace from a harness the enum has not heard of is rejected at ingest before
   * anyone can look at it. That happened for real: `claude-trace` posting
   * `harness: "claude-code"` was refused by `agentarena --serve` with
   * `400 invalid_trace`, while the same trace was fine under `"unknown"` and the
   * adapter tagged it on the root span instead.
   *
   * The values below are the ones this repo knows how to name; anything else is
   * accepted and carried through verbatim, so a third-party harness is not
   * second-class. Consumers that care (the sidebar, the top bar) only ever
   * print it, so an unfamiliar value is a label, not a crash. Keep this list in
   * sync with `Harness::KNOWN` in `agentarena-core/src/model.rs` — the Rust
   * server reads the same field and must accept what this writes.
   */
  harness: KnownHarness | (string & {});
  /** Absolute path on disk, when the trace came from a file. */
  file?: string;
  /** Session id inside the harness, when applicable. */
  sessionId?: string;
}

/** Harness names this repo recognises by name; any other string is still valid. */
export type KnownHarness = "pi" | "arena" | "otel" | "claude-code" | "unknown";

export const KNOWN_HARNESSES: readonly KnownHarness[] = [
  "pi",
  "arena",
  "otel",
  "claude-code",
  "unknown",
];

/**
 * Is this a harness name a stored trace may carry?
 *
 * A non-empty, printable string is valid; the shape rules are the ones the
 * server needs to store and the viewer to render — no control characters, no
 * leading/trailing space, and a bounded length so a trace file cannot smuggle a
 * megabyte into every sidebar row. `unknown` is the fallback for a trace that
 * names nothing, which is what a hand-written or older file looks like.
 */
export function isHarnessName(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > 64) return false;
  if (value !== value.trim()) return false;
  return /^[\w.:-]+$/.test(value);
}

/**
 * The harness a trace declares, or `unknown` when it declares nothing usable.
 *
 * Returns `string`, not `KnownHarness`: `KnownHarness | string` would collapse to
 * `string` anyway, and pretending otherwise makes the signature lie about what a
 * caller can rely on.
 */
export function harnessName(value: unknown): string {
  return isHarnessName(value) ? value : "unknown";
}

export interface TraceTotals {
  spanCount: number;
  llmCalls: number;
  toolCalls: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cost: number;
  /** Wall-clock duration of the whole trace. */
  durationMs: number;
  /** Sum of span durations (overcounts parallelism — useful as a work metric). */
  busyMs: number;
}

export interface Trace {
  id: string;
  /** Display name; falls back to first user message in the UI. */
  name: string;
  /** Working directory / project the agent ran in. */
  cwd?: string;
  model?: string;
  provider?: string;
  startedAt: Millis;
  endedAt: Millis | null;
  source: TraceSource;
  spans: Span[];
  links: SpanLink[];
  /** Structural problems found while normalizing; surfaced in the UI, never thrown. */
  issues: TraceIssue[];
  totals: TraceTotals;
}

export interface TraceIssue {
  code: TraceIssueCode;
  severity: "warning" | "error";
  message: string;
  spanId?: string;
}

export type TraceIssueCode =
  | "orphan-span"
  | "duplicate-id"
  | "cycle-detected"
  | "negative-duration"
  | "missing-timestamp"
  | "unknown-kind"
  | "unknown-status"
  | "empty-trace";

export const EMPTY_TOTALS: TraceTotals = {
  spanCount: 0,
  llmCalls: 0,
  toolCalls: 0,
  errors: 0,
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  cost: 0,
  durationMs: 0,
  busyMs: 0,
};

export function isTerminalStatus(status: SpanStatus): boolean {
  return status === "ok" || status === "error" || status === "cancelled";
}

/**
 * Loose typings for pi session JSONL entries.
 *
 * These intentionally mirror only the fields the adapter reads. Session files
 * evolve and carry adapter-specific extras, so everything here is optional and
 * always validated at parse time rather than trusted.
 */

export interface RawSessionHeader {
  type: "session";
  version?: number;
  id?: string;
  timestamp?: string;
  cwd?: string;
  parentSession?: string;
  piVersion?: string;
  name?: string;
}

export interface RawEntryBase {
  type: string;
  id?: string;
  parentId?: string | null;
  timestamp?: string;
}

export interface RawTextBlock {
  type: "text";
  text?: string;
}

export interface RawThinkingBlock {
  type: "thinking";
  text?: string;
  thinking?: string;
}

export interface RawImageBlock {
  type: "image";
  data?: string;
  mimeType?: string;
}

export interface RawToolCallBlock {
  type: "toolCall";
  id?: string;
  name?: string;
  arguments?: unknown;
}

export type RawContentBlock = RawTextBlock | RawThinkingBlock | RawImageBlock | RawToolCallBlock | { type: string };

export interface RawUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
  totalTokens?: number;
  cost?: { total?: number; input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
}

export interface RawNestedCall {
  id?: string;
  name?: string;
  arguments?: unknown;
  status?: string;
  durationMs?: number;
  error?: string;
}

export interface RawMessage {
  role?: string;
  content?: string | RawContentBlock[];
  timestamp?: number;
  /**
   * How long the work behind this message took, in ms. Present on assistant
   * messages (the model call) and on `toolResult` messages (the tool run), and
   * it is what the adapters place a span with. Absent in files recorded before
   * the field was written, so every reader must keep a fallback.
   */
  durationMs?: number;
  // assistant
  api?: string;
  provider?: string;
  model?: string;
  responseModel?: string;
  thinkingLevel?: string;
  stopReason?: string;
  errorMessage?: string;
  usage?: RawUsage;
  // tool result
  toolCallId?: string;
  toolName?: string;
  details?: unknown;
  isError?: boolean;
  nestedCalls?: { calls?: RawNestedCall[]; complete?: boolean };
  // custom message
  customType?: string;
  display?: boolean;
  // bash execution
  command?: string;
  output?: string;
  exitCode?: number;
  cancelled?: boolean;
  truncated?: boolean;
  // summaries
  summary?: string;
  tokensBefore?: number;
}

export interface RawMessageEntry extends RawEntryBase {
  type: "message";
  message?: RawMessage;
}

export interface RawCompactionEntry extends RawEntryBase {
  type: "compaction";
  summary?: string;
  firstKeptEntryId?: string;
  tokensBefore?: number;
  usage?: RawUsage;
  fromHook?: boolean;
}

export interface RawBranchSummaryEntry extends RawEntryBase {
  type: "branch_summary";
  summary?: string;
  fromId?: string | null;
  usage?: RawUsage;
}

export interface RawModelChangeEntry extends RawEntryBase {
  type: "model_change";
  provider?: string;
  modelId?: string;
}

export interface RawThinkingLevelEntry extends RawEntryBase {
  type: "thinking_level_change";
  thinkingLevel?: string;
}

export interface RawLabelEntry extends RawEntryBase {
  type: "label";
  targetId?: string;
  label?: string;
}

export interface RawCustomEntry extends RawEntryBase {
  type: "custom";
  customType?: string;
  data?: unknown;
}

export interface RawCustomMessageEntry extends RawEntryBase {
  type: "custom_message";
  customType?: string;
  content?: string | RawContentBlock[];
  display?: boolean;
  details?: unknown;
}

export interface RawSessionInfoEntry extends RawEntryBase {
  type: "session_info";
  name?: string;
}

export interface RawContextEditEntry extends RawEntryBase {
  type: "context_edit";
  targetId?: string;
  replacement?: unknown;
}

export interface RawUsageEntry extends RawEntryBase {
  type: "usage";
  kind?: string;
  provider?: string;
  model?: string;
  usage?: RawUsage;
}

/**
 * Known entry shapes, as a discriminated union. Unknown entry types still reach
 * the adapter (sessions evolve) and land in its default branch; the parser is the
 * single place that asserts this type, so narrowing works everywhere else.
 */
export type RawEntry =
  | RawMessageEntry
  | RawCompactionEntry
  | RawBranchSummaryEntry
  | RawModelChangeEntry
  | RawThinkingLevelEntry
  | RawLabelEntry
  | RawCustomEntry
  | RawCustomMessageEntry
  | RawSessionInfoEntry
  | RawContextEditEntry
  | RawUsageEntry;

export interface RawSession {
  header: RawSessionHeader | null;
  entries: RawEntry[];
  /** Lines that failed JSON.parse, kept so the UI can report corruption. */
  badLines: Array<{ line: number; text: string }>;
}

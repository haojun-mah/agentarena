/**
 * Raw shapes of Claude Code's on-disk transcript, as observed on real files
 * (claude 2.1.195 / 2.1.201, `~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl`).
 *
 * Every field is optional on purpose. The format is append-only JSONL written by
 * a program we do not control: a reader that requires a field will one day throw
 * on a file it could have understood, and a reader that requires *no* field can
 * still choose what to believe per record. `type` is the only discriminator, and
 * even that is a plain string here so an unknown record type becomes a counted
 * skip instead of a crash.
 */

/** One line of the transcript. Fields are read opportunistically. */
export interface RawRecord {
  /** "user" | "assistant" | "system" | "attachment" | "ai-title" | … */
  type?: string;
  /** Per-line identity. Every conversation record has one. */
  uuid?: string;
  /** Previous record in the conversation. `null` marks a prompt that starts a turn. */
  parentUuid?: string | null;
  /** ISO 8601, written when the record was persisted. */
  timestamp?: string;
  sessionId?: string;
  cwd?: string;
  version?: string;
  gitBranch?: string;
  isSidechain?: boolean;
  /**
   * Groups a prompt with everything it caused. Present on every conversation
   * record on the files we have (141/141 user records, 249/249 assistant),
   * which is what makes exact turn attribution possible.
   */
  promptId?: string;
  /** `system` records carry the subtype; "turn_duration" is the useful one. */
  subtype?: string;
  /** On `system`/`turn_duration`: the harness's own wall-clock for the turn. */
  durationMs?: number;
  /** On `system`/`turn_duration`: records in the turn, by the harness's count. */
  messageCount?: number;
  isMeta?: boolean;
  /** Set on assistant records the CLI synthesized instead of receiving. */
  isApiErrorMessage?: boolean;
  /** e.g. "authentication_failed" on a synthesized error message. */
  error?: string;
  /** On `ai-title`: a human-readable title the CLI generated for the session. */
  aiTitle?: string;
  /** On `last-prompt`: the newest prompt text, plus a pointer to the leaf. */
  lastPrompt?: string;
  leafUuid?: string;
  /** On `attachment`: injected context (skill listing, file edit notice, …). */
  attachment?: RawAttachment;
  /** On a user record that carries tool results: the tool's structured output. */
  toolUseResult?: unknown;
  /** On a tool-result user record: the assistant record that issued the call. */
  sourceToolAssistantUUID?: string;
  /** On `queue-operation` and `permission-mode` records. */
  operation?: string;
  permissionMode?: string;
  message?: RawMessage;
  [key: string]: unknown;
}

export interface RawAttachment {
  type?: string;
  /** Textual payload of listing deltas and file-edit notices. */
  content?: string;
  [key: string]: unknown;
}

export interface RawMessage {
  /** Constant across the content blocks of one assistant message. */
  id?: string;
  role?: string;
  model?: string;
  type?: string;
  /** A prompt is a plain string; everything else is an array of blocks. */
  content?: string | RawBlock[];
  stop_reason?: string | null;
  stop_sequence?: string | null;
  usage?: RawUsage;
  [key: string]: unknown;
}

/**
 * One block of `message.content`.
 *
 * Deliberately a single loose shape rather than a discriminated union: the CLI
 * adds block types over time (`image`, `document`, …) and a union would make
 * every read of an unknown block a type error, which is exactly the wrong
 * pressure — the adapter should degrade to "unknown block" at runtime, not fail
 * to compile. Every field is optional, so `contentTypes` reporting is honest
 * about what was actually present.
 */
export interface RawBlock {
  type?: string;
  text?: string;
  thinking?: string;
  signature?: string;
  /** On `tool_use`. */
  id?: string;
  name?: string;
  input?: unknown;
  /** On `tool_result`. */
  tool_use_id?: string;
  is_error?: boolean;
  /** A string on every sample, but the field is typed as the wider thing. */
  content?: unknown;
  source?: { media_type?: string; data?: string };
  [key: string]: unknown;
}

/**
 * Token accounting. The four counters are not the four fields of
 * `SpanUsage`; the mapping is documented in `adapt.ts` because it is the one
 * place where a plausible reading gives wrong totals.
 */
export interface RawUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  service_tier?: string | null;
  cache_creation?: {
    ephemeral_1h_input_tokens?: number;
    ephemeral_5m_input_tokens?: number;
  };
  /** Present on some responses; a list of per-iteration counters when set. */
  iterations?: RawUsage[] | null;
  speed?: string | null;
  [key: string]: unknown;
}

/** Structural tool output stored next to the tool_result block. */
export interface RawToolResultDetail {
  stdout?: string;
  stderr?: string;
  interrupted?: boolean;
  isImage?: boolean;
  noOutputExpected?: boolean;
  returnCodeInterpretation?: string;
  persistedOutputPath?: string;
  persistedOutputSize?: number;
  filePath?: string;
  oldString?: string;
  newString?: string;
  replaceAll?: boolean;
  userModified?: boolean;
  structuredPatch?: unknown;
  originalFile?: string;
  content?: string;
  type?: string;
  file?: { filePath?: string; content?: string; numLines?: number };
  [key: string]: unknown;
}

/** One parsed transcript: records in file order, plus what could not be read. */
export interface RawTranscript {
  records: RawRecord[];
  badLines: Array<{ line: number; text: string }>;
}

/**
 * Parse transcript text into records.
 *
 * A line that is not JSON is collected rather than thrown: the CLI appends while
 * we read, so the final line of a live file is routinely half-written, and a
 * reader that fails the whole session on a torn tail can never follow a run.
 */
export function parseTranscriptText(text: string): RawTranscript {
  const records: RawRecord[] = [];
  const badLines: Array<{ line: number; text: string }> = [];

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
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      badLines.push({ line: i + 1, text: line.slice(0, 500) });
      continue;
    }
    records.push(parsed as RawRecord);
  }

  return { records, badLines };
}

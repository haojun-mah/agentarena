import { stat } from "node:fs/promises";
import type { Trace } from "@agentarena/schema";
import { adaptTranscript } from "./adapt.js";
import type { AdaptedTrace } from "./adapt.js";
import { followTranscript, listTranscripts } from "./discover.js";
import type { TranscriptFollower } from "./discover.js";

/**
 * Directory watcher: translate every Claude Code session under a projects root
 * into a trace and push it at a running agentarena server.
 *
 * Why polling instead of `fs.watch`: the CLI appends with buffered writes and
 * `fs.watch` on Linux reports `rename` for the atomic replace it does on
 * rotation, with no guarantee about how much of the last line is on disk. A
 * 250ms stat poll is cheaper than the correctness argument, and the incremental
 * byte-offset reader means a poll costs one `stat` per file plus the bytes
 * actually appended.
 *
 * Why `POST /api/runs` and not the live endpoints: the trace id is derived from
 * the session id, so republishing after every change updates the SAME run in the
 * viewer. The live API allocates its own id per start (`live_<time>_<rand>`), so
 * a watcher that restarts, or that follows three sessions at once, would litter
 * the sidebar with duplicate runs of one session. The push route is also what the
 * task asked for, and it is the one both servers implement.
 */

export interface WatchOptions {
  /** Projects root, a single project directory, or one `.jsonl` file. */
  root?: string;
  /** Base URL of the server, e.g. http://127.0.0.1:4477. */
  url?: string;
  /** Poll interval in milliseconds. */
  intervalMs?: number;
  /** Only publish files modified within this many ms. Default: all. */
  sinceMs?: number;
  /** Stop after this many files (newest first). Default: all. */
  limit?: number;
  /** Maximum files to publish per pass. */
  concurrency?: number;
  /** Log each publish. */
  verbose?: boolean;
  /** Publish once, then stop. */
  once?: boolean;
  /** Do not POST; call `onTrace` instead (used by tests and `--dry`). */
  onTrace?: (trace: Trace, info: { file: string; skipped: Record<string, number>; changed: boolean }) => void | Promise<void>;
  /** Called after each pass, for the CLI to print progress. */
  onPass?: (summary: { published: number; errors: number }) => void;
  /** Aborting stops the loop. */
  signal?: AbortSignal;
}

export interface WatchState {
  followers: Map<
    string,
    { follower: TranscriptFollower; mtimeMs: number; sizeBytes: number; lastTraceId?: string }
  >;
  published: number;
  errors: number;
  /** Trace ids published at least once, so a pass does not republish a quiet file. */
  seen: Set<string>;
}

/**
 * Publish one file's trace. Returns the adapter result, or null when nothing new
 * was appended and the trace was already delivered.
 *
 * The trace id is stable (derived from the session id), so re-publishing the same
 * id is an upsert, not a duplicate — but a quiet file on a 250ms poll would
 * otherwise re-adapt and re-POST its whole span tree four times a second. The
 * last delivered id is remembered per follower and the file is skipped until its
 * byte offset moves.
 */
export async function publishFile(
  file: string,
  state: WatchState,
  options: WatchOptions,
): Promise<{ trace: Trace; adapted: AdaptedTrace; changed: boolean } | null> {
  const entry = state.followers.get(file);
  if (!entry) return null;
  const changed = await entry.follower.poll();
  const adapted = adaptTranscript(entry.follower.snapshot(), { file });
  const { trace } = adapted;
  const alreadyDelivered = state.seen.has(trace.id);
  if (changed === 0 && alreadyDelivered) return null;
  state.seen.add(trace.id);
  entry.lastTraceId = trace.id;
  if (options.onTrace) {
    await options.onTrace(trace, { file, skipped: adapted.skipped, changed: changed > 0 });
  } else if (options.url) {
    await postTrace(options.url, trace);
  }
  return { trace, adapted, changed: changed > 0 };
}

/** POST a whole trace. The server answers 201 `{id}` or 4xx `{error, message}`. */
export async function postTrace(url: string, trace: Trace): Promise<void> {
  const endpoint = `${url.replace(/\/$/, "")}/api/runs`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(trace),
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`POST ${endpoint} -> ${response.status}: ${text.slice(0, 500)}`);
  }
}

/**
 * Resolve a `--root` argument into the transcript files to watch.
 *
 * Accepts any of the three things a user actually has at hand: the projects root
 * (`~/.claude/projects`), one project directory inside it, or a single
 * `<sessionId>.jsonl`. `listTranscripts` walks two levels down, so pointing it at
 * a project directory lists that project's files and finds nothing one level
 * deeper — the file case is the only one it cannot answer.
 */
export async function resolveFiles(root: string, limit?: number): Promise<string[]> {
  const listed = await listTranscripts(root);
  if (listed.length > 0) {
    const files = listed.map((info) => info.file);
    return limit !== undefined && limit >= 0 ? files.slice(0, limit) : files;
  }
  try {
    const info = await stat(root);
    if (info.isFile() && info.size >= 0) return [root];
  } catch {
    // Not a file either: nothing to watch, and the caller reports zero files.
  }
  return [];
}

/** One pass: register new files, publish changed ones. */
export async function scan(
  root: string,
  state: WatchState,
  options: WatchOptions,
): Promise<{ published: number; errors: number; files: string[] }> {
  const files = await resolveFiles(root, options.limit);
  let published = 0;
  let errors = 0;

  for (const file of files) {
    let info;
    try {
      info = await stat(file);
    } catch {
      continue;
    }
    if (options.sinceMs !== undefined && options.sinceMs > 0 && Date.now() - info.mtimeMs > options.sinceMs) {
      continue;
    }
    const entry = state.followers.get(file);
    if (!entry) {
      state.followers.set(file, {
        follower: followTranscript(file),
        mtimeMs: info.mtimeMs,
        sizeBytes: info.size,
      });
    } else {
      entry.mtimeMs = info.mtimeMs;
      entry.sizeBytes = info.size;
    }
    try {
      const result = await publishFile(file, state, options);
      if (result) published += 1;
    } catch (error) {
      errors += 1;
      if (options.verbose) console.error(`[claude-trace] ${file}: ${(error as Error).message}`);
    }
  }

  return { published, errors, files };
}

/** Watch forever (or until `signal` aborts). */
export async function watch(options: WatchOptions = {}): Promise<WatchState> {
  const root = options.root ?? undefined;
  if (!root) throw new Error("watch() needs a root");
  const intervalMs = options.intervalMs ?? 250;
  const state: WatchState = { followers: new Map(), published: 0, errors: 0, seen: new Set() };

  let aborted = false;
  const onAbort = () => {
    aborted = true;
  };
  options.signal?.addEventListener("abort", onAbort);

  try {
    for (;;) {
      const summary = await scan(root, state, options);
      state.published += summary.published;
      state.errors += summary.errors;
      options.onPass?.({ published: summary.published, errors: summary.errors });
      if (options.once) break;
      if (aborted) break;
      await sleep(intervalMs, options.signal);
      if (aborted) break;
    }
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
  }

  return state;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    // An abort during the wait resolves immediately instead of holding the loop
    // for a full interval; the loop's own check decides what to do next.
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

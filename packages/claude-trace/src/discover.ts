import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { adaptTranscript } from "./adapt.js";
import { parseTranscriptText } from "./raw.js";
import type { RawRecord, RawTranscript } from "./raw.js";
import type { Trace } from "@agentarena/schema";

/**
 * Session discovery and incremental reading.
 *
 * Claude Code stores one transcript per session at
 * `~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl`, where the encoded cwd
 * replaces every `/` and `.` with `-`. The encoding is lossy in both directions,
 * so the directory name is a label and the `cwd` inside the records is the truth.
 *
 * The file is append-only: the CLI writes a record and moves on. So a follower
 * reads from a byte offset and keeps the tail after the last newline for the next
 * pass — the final line of a live transcript is routinely half-written, and
 * re-parsing whole files on every poll would cost O(n²) on a long session.
 */

export function defaultProjectsRoot(): string {
  return join(homedir(), ".claude", "projects");
}

export interface TranscriptFileInfo {
  /** Absolute path to the .jsonl file. */
  file: string;
  /** Encoded project directory name, e.g. `-home-me-code-demo`. */
  project: string;
  /** Best-effort cwd decoded from the directory name. Lossy; prefer the header. */
  cwdGuess: string;
  sessionId: string;
  mtimeMs: number;
  sizeBytes: number;
}

/**
 * Decode a project directory name into a path, for display only.
 *
 * The CLI maps both `/` and `.` to `-`, so `-home-me-code-demo` could be
 * `/home/me/code/demo`, `/home/me/code-demo`, or `/home/me.code/demo`. Every
 * sample on this machine happens to decode correctly, which is exactly why the
 * decoding must not be trusted: use the `cwd` recorded inside the records.
 */
export function decodeProjectDir(dirName: string): string {
  const trimmed = dirName.replace(/^-/, "").replace(/-$/, "");
  if (!trimmed) return "/";
  return `/${trimmed.replace(/-/g, "/")}`;
}

/**
 * List every transcript under a projects root, newest first.
 *
 * Stats only — no parsing — so a poll over a large `~/.claude` is cheap. Files
 * are two levels down (project dir, then `<sessionId>.jsonl`); anything deeper
 * (`<sessionId>/`, `memory/`) holds subagent state or notes, not transcripts.
 */
export async function listTranscripts(
  root = defaultProjectsRoot(),
): Promise<TranscriptFileInfo[]> {
  // Called with one project directory rather than the projects root: the files
  // are directly inside it, so the walk is one level shallower. Detecting it by
  // "the children are .jsonl files" is what makes `--root <project dir>` work
  // without a second flag.
  const direct = await listDirectTranscripts(root);
  if (direct.length > 0) return direct;
  const out: TranscriptFileInfo[] = [];
  let projects: string[];
  try {
    projects = await readdir(root);
  } catch {
    return out;
  }

  for (const project of projects) {
    let files: string[];
    try {
      files = await readdir(join(root, project));
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.endsWith(".jsonl")) continue;
      const full = join(root, project, file);
      try {
        const info = await stat(full);
        if (!info.isFile()) continue;
        out.push({
          file: full,
          project,
          cwdGuess: decodeProjectDir(project),
          sessionId: file.replace(/\.jsonl$/, ""),
          mtimeMs: info.mtimeMs,
          sizeBytes: info.size,
        });
      } catch {
        // Vanished between readdir and stat; the next poll will not see it either.
      }
    }
  }

  out.sort((a, b) => b.mtimeMs - a.mtimeMs || a.file.localeCompare(b.file));
  return out;
}

/** Transcripts sitting directly in `dir` (a project directory), newest first. */
async function listDirectTranscripts(dir: string): Promise<TranscriptFileInfo[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const out: TranscriptFileInfo[] = [];
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const full = join(dir, name);
    try {
      const info = await stat(full);
      if (!info.isFile()) continue;
      out.push({
        file: full,
        project: basename(dir),
        cwdGuess: decodeProjectDir(basename(dir)),
        sessionId: name.replace(/\.jsonl$/, ""),
        mtimeMs: info.mtimeMs,
        sizeBytes: info.size,
      });
    } catch {
      // Vanished mid-walk.
    }
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs || a.file.localeCompare(b.file));
  return out;
}

/** Read a byte range of a file. Returns bytes plus the new offset to resume at. */
export interface Chunk {
  text: string;
  /** Byte offset just past the last newline consumed. */
  offset: number;
  /** Bytes held back because they did not end in a newline yet. */
  pendingBytes: number;
}

/**
 * Read everything appended since `offset`, up to and including the last newline.
 *
 * A partial trailing line is not returned: it is not valid JSON yet, and handing
 * it to the parser produces a `badLines` entry that would be reported as a
 * corrupt transcript rather than as a write in progress. The offset returned is
 * therefore at most `size`, and equal to `offset` when no newline arrived.
 */
export async function readChunk(file: string, offset: number, maxBytes = 8 * 1024 * 1024): Promise<Chunk> {
  const handle = await open(file, "r");
  try {
    const info = await handle.stat();
    const available = Math.max(0, Math.min(info.size - offset, maxBytes));
    if (available === 0) return { text: "", offset, pendingBytes: Math.max(0, info.size - offset) };
    const buffer = Buffer.alloc(available);
    const { bytesRead } = await handle.read(buffer, 0, available, offset);
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    const lastNewline = text.lastIndexOf("\n");
    if (lastNewline === -1) {
      return { text: "", offset, pendingBytes: Math.max(0, info.size - offset) };
    }
    return {
      text: text.slice(0, lastNewline + 1),
      // Byte length, not string length: a multi-byte character in the chunk
      // would otherwise advance the offset by fewer bytes than were read and
      // re-parse part of the file forever.
      offset: offset + Buffer.byteLength(text.slice(0, lastNewline + 1), "utf8"),
      pendingBytes: Math.max(0, info.size - (offset + Buffer.byteLength(text.slice(0, lastNewline + 1), "utf8"))),
    };
  } finally {
    await handle.close();
  }
}

/** A transcript follower: parse only what was appended since the last call. */
export interface TranscriptFollower {
  readonly file: string;
  /** Byte offset of the next unread line. */
  readonly offset: number;
  /** Records parsed so far, in file order. */
  readonly records: RawRecord[];
  /** Lines that could not be parsed, in file order. */
  readonly badLines: Array<{ line: number; text: string }>;
  /** Read what is new. Returns how many records were added. */
  poll(): Promise<number>;
  /** The whole transcript as the adapter wants it. */
  snapshot(): RawTranscript;
  /** True when the file shrank, which means it was replaced rather than appended. */
  readonly truncated: boolean;
}

export function followTranscript(file: string): TranscriptFollower {
  let offset = 0;
  const records: RawRecord[] = [];
  const badLines: Array<{ line: number; text: string }> = [];
  let truncated = false;
  let line = 0;

  const follower: TranscriptFollower = {
    file,
    records,
    badLines,
    poll: async () => {
      // A file that got shorter was replaced (`--resume` onto the same path, or a
      // rotation), not appended to. Keeping the old offset would read from the
      // middle of a record and report every following line as unparseable, so
      // the follower starts over and says that it did.
      try {
        const size = (await stat(file)).size;
        if (size < offset) {
          offset = 0;
          records.length = 0;
          badLines.length = 0;
          line = 0;
          truncated = true;
        }
      } catch {
        return 0;
      }

      const before = records.length;
      const chunk = await readChunk(file, offset);
      if (chunk.text === "") return 0;
      const parsed = parseTranscriptText(chunk.text);
      // Line numbers continue across polls so an issue can name the real line.
      for (const bad of parsed.badLines) badLines.push({ line: line + bad.line, text: bad.text });
      line += chunk.text.split("\n").length - 1;
      for (const record of parsed.records) records.push(record);
      offset = chunk.offset;
      return records.length - before;
    },
    snapshot: () => ({ records, badLines }),
    get truncated() {
      return truncated;
    },
    get offset() {
      return offset;
    },
  };

  return follower;
}

/** Read a whole transcript and normalize it into a trace. */
export async function loadTranscriptTrace(
  file: string,
  options: { traceId?: string } = {},
): Promise<Trace> {
  const follower = followTranscript(file);
  await follower.poll();
  let size = 0;
  try {
    size = (await stat(file)).size;
  } catch {
    // Keep whatever the poll read; a vanished file still has its records.
  }
  // A file larger than one chunk is read in more than one poll.
  while (follower.offset < size) {
    const added = await follower.poll();
    if (added === 0) break;
  }
  const { trace } = adaptTranscript(follower.snapshot(), {
    file,
    ...(options.traceId ? { traceId: options.traceId } : {}),
  });
  if (!trace.name.trim()) trace.name = basename(file).replace(/\.jsonl$/, "");
  return trace;
}

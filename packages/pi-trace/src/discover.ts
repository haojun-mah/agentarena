import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { adaptSession, parseSessionText } from "./adapt.js";
import type { Trace } from "@agentarena/schema";

/**
 * Session discovery.
 *
 * pi stores sessions as `~/.pi/agent/sessions/--<encoded-cwd>--/<timestamp>_<id>.jsonl`.
 * The directory name is a lossy encoding of the cwd, so the real cwd is read
 * from each file's header instead of being decoded from the path.
 */

export function defaultSessionsRoot(): string {
  return join(homedir(), ".pi", "agent", "sessions");
}

export interface SessionFileInfo {
  /** Absolute path to the .jsonl file. */
  file: string;
  /** Encoded project directory name, e.g. `--home-user-code-demo--`. */
  project: string;
  /**
   * Best-effort cwd decoded from the directory name. Lossy by construction: the
   * encoding maps both `/` and `-` to `-`, so `/home/me/my-project` and
   * `/home/me/my/project` share a directory name and only the header knows
   * which one this is. Prefer `cwd` when it was read; use this as a label only.
   */
  cwdGuess: string;
  /** cwd recorded in the session header, present only when it was read. */
  cwd?: string | null;
  sessionId: string;
  mtimeMs: number;
  sizeBytes: number;
}

/**
 * Decode a project directory name into a path for display.
 *
 * This cannot be exact: pi encodes `-` (a real character in many directory
 * names) the same way as the `/` separator, so every hyphen becomes a
 * separator and any path containing a dash decodes to a path that does not
 * exist. That is why session files are grouped by their header cwd when one is
 * available and this is used only as a fallback label.
 */
export function decodeProjectDir(dirName: string): string {
  const trimmed = dirName.replace(/^--/, "").replace(/--$/, "");
  if (!trimmed) return "/";
  return `/${trimmed.replace(/-/g, "/")}`;
}

/**
 * List every session file under a root, newest first. Cheap: stats only, no
 * parsing, unless `withCwd` asks for the header cwd.
 *
 * With `withCwd` the header of one file per project directory is read and its
 * cwd is attached to every file in that directory: sessions are written under
 * one directory per cwd, and a header read per file would cost 33 opens where
 * one per project costs 12. A file whose header is unreadable falls back to a
 * sibling's cwd, and only a project with no readable header anywhere keeps
 * `cwd: null` (the caller then shows `cwdGuess`).
 */
export async function listSessionFiles(
  root = defaultSessionsRoot(),
  options: { withCwd?: boolean } = {},
): Promise<SessionFileInfo[]> {
  const out: SessionFileInfo[] = [];
  // project -> cwd, filled on first readable header. Absent means "not yet
  // known", which is different from a project where every header was unreadable
  // (stored as null so each file is not retried against the same bad neighbour).
  const cwdByProject = new Map<string, string | null>();
  let projects: string[];
  try {
    projects = await readdir(root);
  } catch {
    return out;
  }

  for (const project of projects) {
    const projectDir = join(root, project);
    let files: string[];
    try {
      files = await readdir(projectDir);
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.endsWith(".jsonl")) continue;
      const full = join(projectDir, file);
      try {
        const info = await stat(full);
        if (!info.isFile()) continue;
        let cwd: string | null | undefined;
        if (options.withCwd) {
          const known = cwdByProject.get(project);
          if (known === undefined) {
            cwdByProject.set(project, await sessionCwd(full));
          } else if (known === null) {
            // The first file we tried was truncated; keep looking, but do not
            // reopen a file we already gave up on once a sibling answered.
            const found = await sessionCwd(full);
            if (found !== null) cwdByProject.set(project, found);
          }
          cwd = cwdByProject.get(project);
        }
        out.push({
          file: full,
          project,
          cwdGuess: decodeProjectDir(project),
          ...(options.withCwd ? { cwd: cwd ?? null } : {}),
          sessionId: file.replace(/\.jsonl$/, ""),
          mtimeMs: info.mtimeMs,
          sizeBytes: info.size,
        });
      } catch {
        // File vanished between readdir and stat; ignore.
      }
    }
  }

  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}

export interface LoadOptions {
  /** Fail loudly instead of throwing only for missing files. */
  strict?: boolean;
}

/** Read and normalize one session file into a trace. */
export async function loadSessionTrace(file: string, options: LoadOptions = {}): Promise<Trace> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (options.strict) throw error;
    throw new Error(`Could not read session file: ${file}`);
  }
  const raw = parseSessionText(text);
  const { trace } = adaptSession(raw, { file });
  if (!trace.name.trim()) {
    trace.name = basename(file).replace(/\.jsonl$/, "");
  }
  return trace;
}

/**
 * Pick the newest session file for a cwd (or globally).
 * Used by the viewer's "open most recent run" and by CLI output.
 *
 * The cwd filter is a filter, not a hint: when it is given and no session in
 * any project has that header cwd, the answer is `null`. It used to fall back
 * to `files[0]` — the globally newest file — so a viewer asking for this
 * directory's latest run silently opened a different project's session, and
 * nothing in the result said the filter had matched nothing.
 */
export async function newestSessionFile(
  options: { root?: string; cwd?: string } = {},
): Promise<string | null> {
  const files = await listSessionFiles(options.root);
  if (files.length === 0) return null;
  if (!options.cwd) return files[0]!.file;

  // Files are mtime-ordered newest first, so the first header match is the
  // newest match: no need to scan the rest, and no need to keep a top-5 list.
  for (const candidate of files) {
    if ((await sessionCwd(candidate.file)) === options.cwd) return candidate.file;
  }
  return null;
}

/** The cwd recorded in a session file's header, or null if unreadable. */
async function sessionCwd(file: string): Promise<string | null> {
  try {
    const firstLine = await readFirstLine(file);
    if (!firstLine) return null;
    const parsed = JSON.parse(firstLine) as { cwd?: unknown };
    return typeof parsed.cwd === "string" ? parsed.cwd : null;
  } catch {
    // A truncated or half-written header is not a match; the next file may be.
    return null;
  }
}

const MAX_HEADER_BYTES = 1024 * 1024;

async function readFirstLine(file: string): Promise<string | null> {
  const { open } = await import("node:fs/promises");
  const handle = await open(file, "r");
  try {
    // A session header can exceed one small read (long cwd, extra fields), so
    // grow the window until the newline is found rather than truncating the
    // line and failing to parse a header that was perfectly good.
    let window = 4096;
    for (;;) {
      const buffer = Buffer.alloc(window);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead === 0) return null;
      const text = buffer.subarray(0, bytesRead).toString("utf8");
      const newline = text.indexOf("\n");
      if (newline !== -1) return text.slice(0, newline);
      if (bytesRead < window || window >= MAX_HEADER_BYTES) return text;
      window = Math.min(window * 4, MAX_HEADER_BYTES);
    }
  } finally {
    await handle.close();
  }
}

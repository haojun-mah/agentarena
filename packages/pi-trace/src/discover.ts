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
  /** Best-effort cwd; taken from the file name encoding until the header is read. */
  cwdGuess: string;
  sessionId: string;
  mtimeMs: number;
  sizeBytes: number;
}

export function decodeProjectDir(dirName: string): string {
  const trimmed = dirName.replace(/^--/, "").replace(/--$/, "");
  if (!trimmed) return "/";
  return `/${trimmed.replace(/-/g, "/")}`;
}

/** List every session file under a root, newest first. Cheap: stats only, no parsing. */
export async function listSessionFiles(root = defaultSessionsRoot()): Promise<SessionFileInfo[]> {
  const out: SessionFileInfo[] = [];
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
        out.push({
          file: full,
          project,
          cwdGuess: decodeProjectDir(project),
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
 */
export async function newestSessionFile(
  options: { root?: string; cwd?: string } = {},
): Promise<string | null> {
  const files = await listSessionFiles(options.root);
  if (files.length === 0) return null;
  if (!options.cwd) return files[0]!.file;

  const matches: SessionFileInfo[] = [];
  for (const candidate of files) {
    try {
      const firstLine = await readFirstLine(candidate.file);
      if (!firstLine) continue;
      const parsed = JSON.parse(firstLine) as { cwd?: string };
      if (parsed.cwd === options.cwd) matches.push(candidate);
    } catch {
      continue;
    }
    if (matches.length >= 5) break;
  }
  return (matches[0] ?? files[0])!.file;
}

async function readFirstLine(file: string): Promise<string | null> {
  const { open } = await import("node:fs/promises");
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    const newline = text.indexOf("\n");
    return newline === -1 ? text : text.slice(0, newline);
  } finally {
    await handle.close();
  }
}

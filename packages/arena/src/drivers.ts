import { spawn } from "node:child_process";
import type { FetchDriver, ModelDriver, SearchDriver, SearchResult } from "./runner.js";

/**
 * Real drivers, backed by the CLIs already on this machine.
 *
 * Both `pi` and `ketch` are invoked as child processes rather than imported:
 * they are the user's own installed tools with their own auth and config, and
 * shelling out keeps the arena from depending on their internals. The cost is
 * that a missing binary is a runtime error, so each driver checks once and
 * records a readable failure instead of a stack trace per node.
 */

export interface ProcessResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

function run(command: string, args: string[], input?: string, signal?: AbortSignal): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ stdout, stderr, code }));
    if (signal) {
      const onAbort = () => child.kill("SIGTERM");
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

/** Model driver backed by `pi -p` (non-interactive print mode). */
export function piModelDriver(options: { command?: string; model?: string } = {}): ModelDriver {
  const command = options.command ?? "pi";
  const model = options.model;
  return {
    id: `pi:${model ?? "default"}`,
    async complete({ prompt, system }) {
      const text = system ? `${system}\n\n${prompt}` : prompt;
      const args = ["-p", text];
      if (model) args.push("--model", model);
      const result = await run(command, args, undefined);
      if (result.code !== 0) {
        const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`;
        throw new Error(`${command} failed: ${detail.slice(0, 500)}`);
      }
      return { text: result.stdout.trim(), ...(model ? { model } : {}) };
    },
  };
}

/**
 * Search driver backed by `ketch search`.
 *
 * Output is the CLI's text format, which is stable and documented:
 *
 *     Title
 *       https://url
 *       snippet
 *
 * Parsing text rather than adding a JSON flag to ketch keeps this driver from
 * breaking when ketch is upgraded; if the format ever shifts, results parse as
 * fewer entries rather than throwing.
 */
export function ketchSearchDriver(options: { command?: string; backend?: string } = {}): SearchDriver {
  const command = options.command ?? "ketch";
  return {
    id: `ketch:${options.backend ?? "default"}`,
    async search({ query, limit }): Promise<SearchResult[]> {
      const args = ["search", query, "--limit", String(limit)];
      if (options.backend) args.push("--backend", options.backend);
      const result = await run(command, args, undefined);
      if (result.code !== 0) {
        const detail = result.stderr.trim() || `exit ${result.code}`;
        throw new Error(`${command} search failed: ${detail.slice(0, 300)}`);
      }
      return parseKetchResults(result.stdout, limit);
    },
  };
}

const URL_LINE = /^\s+(https?:\/\/\S+)\s*$/;

/** Parses ketch's text output into results. Exported for tests. */
export function parseKetchResults(text: string, limit: number): SearchResult[] {
  const lines = text.split("\n");
  const results: SearchResult[] = [];
  let title = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const urlMatch = URL_LINE.exec(line);
    if (urlMatch) {
      const url = urlMatch[1] ?? "";
      const snippetLines: string[] = [];
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j] ?? "";
        if (next.trim() === "") break;
        if (/^\s{2}\S/.test(next) && !/^\s{2,}\S/.test(next)) break;
        snippetLines.push(next.trim());
      }
      results.push({ title: title.trim(), url, snippet: snippetLines.join(" ").trim() });
      title = "";
      continue;
    }
    // Skip the header block ketch prints above the results; the last
    // non-indented line before a URL is the result's title.
    const isMetadata = /^(query|backend|result_count|results?):/i.test(line);
    if (line.trim() !== "" && !line.startsWith("---") && !isMetadata && !/^\s/.test(line)) {
      title = line;
    }
  }
  return results.slice(0, limit);
}

/** Fetch driver backed by `ketch scrape` in text-only mode. */
export function ketchFetchDriver(options: { command?: string } = {}): FetchDriver {
  const command = options.command ?? "ketch";
  return {
    id: `ketch-scrape`,
    async fetch({ url }) {
      const result = await run(command, ["scrape", url, "--max-chars", "4000", "--trim"], undefined);
      if (result.code !== 0) {
        const detail = result.stderr.trim() || `exit ${result.code}`;
        throw new Error(`${command} scrape failed: ${detail.slice(0, 300)}`);
      }
      return { title: url, text: result.stdout.trim() };
    },
  };
}

/** True when a command exists on PATH. Used by the CLI to explain missing deps. */
export async function haveCommand(command: string): Promise<boolean> {
  try {
    const result = await run("sh", ["-c", `command -v ${JSON.stringify(command)}`], undefined);
    return result.code === 0;
  } catch {
    return false;
  }
}

#!/usr/bin/env node
import { parseArgs } from "node:util";
import { stat } from "node:fs/promises";
import { defaultProjectsRoot, listTranscripts, loadTranscriptTrace } from "./discover.js";
import { watch, type WatchOptions, type WatchState } from "./watch.js";

/**
 * `claude-trace` — one harness's diary in, AgentArena spans out.
 *
 * Three verbs, because there are three things a person wants from an adapter:
 * look at what a session would become (`show`), find out what sessions exist
 * (`list`), and keep a server fed while an agent works (`watch`). The push is a
 * plain `POST /api/runs`, which both servers already implement, so nothing on
 * the agentarena side had to change to gain a second harness.
 *
 * Exit codes: 0 success, 1 runtime failure (unreadable file, refused POST), 2 bad
 * usage. `--dry` prints instead of posting, which is how the adapter is diffed
 * against a real session without a server in the loop.
 */

const USAGE = `claude-trace — AgentArena adapter for Claude Code session logs

usage:
  claude-trace list  [--root DIR]
  claude-trace show  [--root DIR] (--session ID | --file PATH) [--json]
  claude-trace watch [--root DIR] [--url URL] [--interval MS] [--since MS]
                     [--limit N] [--once] [--dry] [--quiet]

options:
  --root DIR      projects root (default ~/.claude/projects), a project
                  directory, or one <sessionId>.jsonl
  --session ID    session id (file stem) to show; newest match wins
  --file PATH     explicit .jsonl to show
  --url URL       server base url (default http://127.0.0.1:4477)
  --interval MS   poll interval for watch (default 250)
  --since MS      only files modified within this many ms
  --limit N       only the newest N files per pass
  --once          one pass, then exit
  --dry           print the trace instead of POSTing it
  --json          print raw trace JSON (show)
  --quiet         no per-file logging

The adapter is read-only on ~/.claude: it opens transcripts, never writes them.
`;

const VERBS = new Set(["list", "show", "watch"]);

export interface Cli {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const consoleIo: Cli = {
  stdout: (text) => process.stdout.write(text + "\n"),
  stderr: (text) => process.stderr.write(text + "\n"),
};

export async function main(argv: string[], io: Cli = consoleIo): Promise<number> {
  const verb = argv[0];
  if (!verb || verb === "--help" || verb === "-h" || verb === "help") {
    io.stdout(USAGE.trimEnd());
    return verb ? 0 : 2;
  }
  if (!VERBS.has(verb)) {
    io.stderr(`unknown command "${verb}"\n\n${USAGE.trimEnd()}`);
    return 2;
  }

  let parsed;
  try {
    parsed = parseArgs({
      args: argv.slice(1),
      allowPositionals: false,
      options: {
        root: { type: "string" },
        session: { type: "string" },
        file: { type: "string" },
        url: { type: "string" },
        interval: { type: "string" },
        since: { type: "string" },
        limit: { type: "string" },
        once: { type: "boolean" },
        dry: { type: "boolean" },
        json: { type: "boolean" },
        quiet: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    io.stderr(`${(error as Error).message}\n\n${USAGE.trimEnd()}`);
    return 2;
  }

  const values = parsed.values;
  if (values.help) {
    io.stdout(USAGE.trimEnd());
    return 0;
  }
  const root = values.root ?? defaultProjectsRoot();

  if (verb === "list") return runList(root, io);
  if (verb === "show") return runShow(root, values, io);
  return runWatch(root, values, io);
}

async function runList(root: string, io: Cli): Promise<number> {
  const files = await listTranscripts(root);
  try {
    const info = await stat(root);
    if (files.length === 0 && info.isFile()) {
      io.stdout(`${root}\t(single transcript)`);
      return 0;
    }
  } catch {
    // `listTranscripts` already returned nothing for an unreadable root.
  }
  if (files.length === 0) {
    io.stderr(`no sessions under ${root}`);
    return 1;
  }
  for (const file of files) {
    const when = new Date(file.mtimeMs).toISOString().replace("T", " ").slice(0, 19);
    io.stdout(`${file.sessionId}\t${when}\t${file.sizeBytes}\t${file.cwdGuess}\t${file.file}`);
  }
  return 0;
}

async function runShow(
  root: string,
  values: { session?: string; file?: string; json?: boolean },
  io: Cli,
): Promise<number> {
  let file = values.file;
  if (!file && values.session) {
    const match = (await listTranscripts(root)).find((info) => info.sessionId === values.session);
    if (!match) {
      io.stderr(`no session "${values.session}" under ${root}`);
      return 1;
    }
    file = match.file;
  }
  if (!file) {
    const newest = (await listTranscripts(root))[0];
    if (!newest) {
      io.stderr(`no sessions under ${root}; pass --file`);
      return 1;
    }
    file = newest.file;
  }

  const trace = await loadTranscriptTrace(file);
  if (values.json) {
    io.stdout(JSON.stringify(trace, null, 2));
    return 0;
  }
  io.stdout(summarize(trace, file));
  return 0;
}

function summarize(trace: Awaited<ReturnType<typeof loadTranscriptTrace>>, file: string): string {
  const lines: string[] = [];
  const byKind = new Map<string, number>();
  for (const span of trace.spans) byKind.set(span.kind, (byKind.get(span.kind) ?? 0) + 1);
  const width = trace.spans.reduce<number>(
    (max, span) => Math.max(max, span.end === null ? Infinity : span.end - span.start),
    -Infinity,
  );
  lines.push(`${trace.name}`);
  lines.push(`  file      ${file}`);
  lines.push(`  cwd       ${trace.cwd ?? "(unknown)"}`);
  lines.push(`  model     ${trace.model ?? "(unknown)"}`);
  lines.push(`  spans     ${trace.spans.length}  ${[...byKind].map(([kind, count]) => `${kind}:${count}`).join(" ")}`);
  lines.push(
    `  span wall ${Number.isFinite(width) ? `${(width / 1000).toFixed(1)}s` : "open-ended"}  ` +
      `trace ${((trace.endedAt ? trace.endedAt : trace.startedAt) - trace.startedAt) / 1000}s`,
  );
  lines.push(
    `  totals    ${trace.totals.spanCount} spans, ${trace.totals.llmCalls} llm, ` +
      `${trace.totals.toolCalls} tools, ${trace.totals.errors} errors, ` +
      `${trace.totals.totalTokens} tokens, busy ${(trace.totals.busyMs / 1000).toFixed(1)}s`,
  );
  if (trace.issues.length > 0) {
    lines.push(`  issues    ${trace.issues.length}`);
    for (const issue of trace.issues.slice(0, 8)) {
      lines.push(`    ${issue.severity} ${issue.code}: ${issue.message}`);
    }
  }
  return lines.join("\n");
}

async function runWatch(
  root: string,
  values: {
    url?: string;
    interval?: string;
    since?: string;
    limit?: string;
    once?: boolean;
    dry?: boolean;
    quiet?: boolean;
  },
  io: Cli,
): Promise<number> {
  // `--dry` swaps the sink, not the pipeline: the same scan, the same adapter,
  // the same per-file dedupe — only the POST is replaced by a line of text. That
  // is what makes a dry run evidence about the adapter rather than about a
  // second code path that only the dry run exercises.
  const options: WatchOptions = {
    root,
    intervalMs: values.interval ? Number(values.interval) : 250,
    ...(values.since ? { sinceMs: Number(values.since) } : {}),
    ...(values.limit ? { limit: Number(values.limit) } : {}),
    ...(values.once || values.dry ? { once: true } : {}),
    verbose: !values.quiet,
  };
  if (values.dry) {
    options.onTrace = (trace, info) => {
      io.stdout(`${info.file}\t${trace.id}\t${trace.spans.length} spans\t${trace.name}`);
    };
  } else {
    options.url = values.url ?? "http://127.0.0.1:4477";
    if (!values.quiet) io.stderr(`[claude-trace] watching ${root} -> ${options.url}`);
  }

  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  options.signal = abort.signal;

  let state: WatchState;
  try {
    state = await watch(options);
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }

  if (!values.quiet && !values.dry) {
    io.stderr(`[claude-trace] ${state.published} publish(es), ${state.errors} error(s)`);
  }
  return state.errors > 0 ? 1 : 0;
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`;

if (invokedDirectly) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`${(error as Error).stack ?? String(error)}\n`);
      process.exitCode = 1;
    },
  );
}

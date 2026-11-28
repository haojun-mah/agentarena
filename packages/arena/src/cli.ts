#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { defaultResearchSpec, type ArenaSpec, type Span, type SpanStatus } from "@agentarena/schema";
import { runSpec, type RunSink } from "@agentarena/arena";
import { ketchFetchDriver, ketchSearchDriver, piModelDriver } from "@agentarena/arena";

/**
 * `agentarena run <spec.json> --goal "..." [--server URL]`
 *
 * Runs a composed spec with real drivers and streams spans into a running
 * agentarena server, so the loop is visible live in the viewer. Without
 * `--server` it runs offline and prints the answer plus a summary.
 */

const HELP = `agentarena — run a composed research loop

Usage:
  agentarena run <spec.json> --goal "question" [options]
  agentarena init [spec.json]        write a starter spec
  agentarena drivers                 report which drivers are available

Options:
  -g, --goal <text>     research question (overrides the spec's input node)
  -s, --server <url>    live-ingest into a running server, e.g. http://127.0.0.1:4477
  -m, --model <id>      model for plan/analyse/output nodes (pi --model)
      --search <cmd>    search driver command (default: ketch)
      --no-fetch        skip page fetching even if the spec uses it
  -q, --quiet           only print the final answer
  -h, --help            show this help
`;

interface Args {
  command: string;
  positional: string[];
  goal?: string;
  server?: string;
  model?: string;
  search?: string;
  noFetch: boolean;
  quiet: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { command: "run", positional: [], noFetch: false, quiet: false };
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    switch (arg) {
      case "-g":
      case "--goal":
        args.goal = argv[++i];
        break;
      case "-s":
      case "--server":
        args.server = argv[++i];
        break;
      case "-m":
      case "--model":
        args.model = argv[++i];
        break;
      case "--search":
        args.search = argv[++i];
        break;
      case "--no-fetch":
        args.noFetch = true;
        break;
      case "-q":
      case "--quiet":
        args.quiet = true;
        break;
      case "-h":
      case "--help":
        args.command = "help";
        break;
      default:
        if (arg.startsWith("-")) throw new Error(`unknown flag ${arg}`);
        rest.push(arg);
    }
  }
  if (rest.length > 0) {
    args.command = rest[0] ?? "run";
    args.positional = rest.slice(1);
  }
  return args;
}

/** Streams spans into a running agentarena server's live-ingest endpoints. */
async function liveServerSink(baseUrl: string, name: string): Promise<{ sink: RunSink; finish: () => Promise<string | null> }> {
  const base = baseUrl.replace(/\/$/, "");
  const started = await fetch(`${base}/api/runs/live/start`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name }),
  });
  if (!started.ok) throw new Error(`live start failed: ${started.status} ${await started.text()}`);
  const { runId } = (await started.json()) as { runId: string };
  const pending = new Set<Promise<unknown>>();

  const send = (path: string, body: unknown): void => {
    const task = fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }).catch((error: unknown) => {
      console.error("  ! span upload failed:", error instanceof Error ? error.message : error);
    });
    pending.add(task);
    void task.finally(() => pending.delete(task));
  };

  return {
    sink: {
      live: true,
      open(span: Span) {
        send(`/api/runs/${runId}/spans`, span);
      },
      close(id: string, patch?: { status?: SpanStatus; end?: number; attributes?: Record<string, unknown> }) {
        send(`/api/runs/${runId}/spans`, {
          id,
          ...(patch?.end !== undefined ? { end: patch.end } : {}),
          ...(patch?.status !== undefined ? { status: patch.status } : {}),
          ...(patch?.attributes ? { attributes: patch.attributes } : {}),
        });
      },
    },
    async finish() {
      await Promise.allSettled([...pending]);
      const done = await fetch(`${base}/api/runs/live/finish`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runId }),
      });
      if (!done.ok) return null;
      const saved = (await done.json()) as { id?: string };
      return saved.id ?? null;
    },
  };
}

async function main(): Promise<number> {
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    console.error(HELP);
    return 2;
  }

  if (args.command === "help") {
    console.log(HELP);
    return 0;
  }

  if (args.command === "drivers") {
    const { haveCommand } = await import("@agentarena/arena");
    const pi = await haveCommand("pi");
    const ketch = await haveCommand("ketch");
    console.log(`pi    ${pi ? "found" : "MISSING"}   (model driver: plan/analyse/output)`);
    console.log(`ketch ${ketch ? "found" : "MISSING"}   (search + scrape driver)`);
    return pi && ketch ? 0 : 1;
  }

  if (args.command === "init") {
    const path = args.positional[0] ?? "arena.json";
    const spec = defaultResearchSpec(Date.now());
    await writeFile(path, `${JSON.stringify(spec, null, 2)}\n`);
    console.log(`wrote ${path} (${spec.nodes.length} nodes)`);
    return 0;
  }

  if (args.command !== "run") {
    console.error(`unknown command "${args.command}"`);
    console.error(HELP);
    return 2;
  }

  const specPath = args.positional[0];
  if (!specPath) {
    console.error("run needs a spec file: agentarena run arena.json --goal \"...\"");
    return 2;
  }

  const spec = JSON.parse(await readFile(resolve(specPath), "utf8")) as ArenaSpec;
  const goal = args.goal ?? readGoalFromSpec(spec);
  if (!goal) {
    console.error("no goal: pass --goal or set config.goal on the input node");
    return 2;
  }

  const drivers = {
    model: piModelDriver(args.model ? { model: args.model } : {}),
    search: ketchSearchDriver(args.search ? { command: args.search } : {}),
    ...(args.noFetch ? {} : { fetch: ketchFetchDriver() }),
  };

  const live = args.server ? await liveServerSink(args.server, spec.name) : null;
  const sink: RunSink = live?.sink ?? memorySinkFallback();

  console.log(`run:    ${spec.name}`);
  console.log(`goal:   ${goal}`);
  console.log(`model:  ${drivers.model.id}`);
  console.log(`search: ${drivers.search.id}`);
  if (args.server) console.log(`live:   ${args.server}`);
  console.log("");

  try {
    const result = await runSpec({ spec, goal, drivers, sink, traceId: `run-${Date.now()}` });
    console.log("");
    if (!args.quiet) {
      console.log(`rounds:  ${result.rounds}`);
      console.log(`nodes:   ${result.nodesRun}`);
      if (result.errors.length > 0) console.log(`errors:  ${result.errors.length} (see trace)`);
    }
    console.log("--- answer ---");
    console.log(result.answer || "(no answer produced)");
    if (live) {
      const savedId = await live.finish();
      if (savedId) console.log(`\ntrace saved: ${savedId} — open it in the viewer`);
    }
    return 0;
  } catch (error) {
    console.error(`\nrun failed: ${error instanceof Error ? error.message : error}`);
    if (live) await live.finish();
    return 1;
  }
}

function memorySinkFallback(): RunSink {
  // Offline runs still emit spans; they are just discarded. Keeping the same
  // sink interface means the runner has one code path, not two.
  return { live: false, open() {}, close() {} };
}

function readGoalFromSpec(spec: ArenaSpec): string | undefined {
  const input = spec.nodes.find((node) => node.kind === "input");
  const goal = input?.config?.goal;
  return typeof goal === "string" && goal.trim() !== "" ? goal : undefined;
}

const invokedDirectly = existsSync(process.argv[1] ?? "");
if (invokedDirectly) {
  main().then((code) => process.exit(code));
}

#!/usr/bin/env node
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { startServer } from "./server.js";

/**
 * `agentarena` CLI.
 *
 *   agentarena serve [--port N] [--data DIR] [--viewer DIR] [--quiet]
 *
 * Kept intentionally tiny: parse flags, find the built viewer if present,
 * start the server, print the URL, and stay alive until Ctrl-C.
 */

interface CliOptions {
  command: string;
  port: number;
  dataDir: string;
  viewerDir?: string;
  host: string;
  quiet: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const args = [...argv];
  const command = args[0] && !args[0].startsWith("-") ? args.shift()! : "serve";
  const options: CliOptions = {
    command,
    port: 4477,
    host: "127.0.0.1",
    dataDir: resolve(process.cwd(), ".agentarena"),
    quiet: false,
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    const next = () => {
      const value = args[i + 1];
      if (value === undefined) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return value;
    };
    switch (arg) {
      case "--port":
      case "-p":
        options.port = Number.parseInt(next(), 10);
        break;
      case "--host":
        options.host = next();
        break;
      case "--data":
        options.dataDir = resolve(next());
        break;
      case "--viewer":
        options.viewerDir = resolve(next());
        break;
      case "--quiet":
      case "-q":
        options.quiet = true;
        break;
      case "--help":
      case "-h":
        options.command = "help";
        break;
      default:
        if (arg.startsWith("-")) throw new Error(`Unknown flag: ${arg}`);
        break;
    }
  }

  if (!Number.isFinite(options.port) || options.port < 1 || options.port > 65535) {
    throw new Error(`Invalid port: ${options.port}`);
  }
  return options;
}

/** Locate apps/viewer/dist relative to this package, walking up to the repo root. */
function findViewerDir(): string | undefined {
  let dir = fileURLToPath(new URL(".", import.meta.url));
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = join(dir, "apps", "viewer", "dist");
    if (existsSync(join(candidate, "index.html"))) return candidate;
    const parent = resolve(dir, "..");
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

const HELP = `
agentarena — trace and visualise agent behaviour

Usage:
  agentarena serve [options]     Start the local trace server (default)
  agentarena help                Show this help

Options:
  -p, --port <n>       Port to listen on (default 4477)
      --host <addr>    Bind address (default 127.0.0.1)
      --data <dir>     Where runs are stored (default ./.agentarena)
      --viewer <dir>   Serve a built viewer from this directory
  -q, --quiet          Suppress per-request logging

Endpoints:
  GET  /api/sessions          List pi session files
  GET  /api/runs              List saved runs
  POST /api/runs/live/start   Begin a live run
  POST /api/runs/:id/spans    Append spans to a live run
  POST /api/runs/live/finish  Persist a live run
  GET  /api/events            Server-sent events for live updates
`;

async function main(): Promise<void> {
  let options: CliOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`agentarena: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }

  if (options.command === "help" || options.command === "--help") {
    console.log(HELP.trim());
    return;
  }

  if (options.command !== "serve") {
    console.error(`agentarena: unknown command "${options.command}"`);
    console.error('Run "agentarena help" for usage.');
    process.exitCode = 1;
    return;
  }

  const viewerDir = options.viewerDir ?? findViewerDir();
  const log = options.quiet ? () => {} : (line: string) => console.log(`  ${line}`);

  const server = await startServer({
    port: options.port,
    host: options.host,
    dataDir: options.dataDir,
    ...(viewerDir ? { viewerDir } : {}),
    log,
  });

  console.log("");
  console.log(`  agentarena listening on ${server.url}`);
  console.log(`  data: ${options.dataDir}`);
  console.log(
    viewerDir
      ? `  viewer: ${viewerDir}`
      : "  viewer: not built (run `pnpm --filter @agentarena/viewer build`)",
  );
  console.log("");

  const shutdown = async () => {
    console.log("\n  shutting down");
    await server.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(1);
});

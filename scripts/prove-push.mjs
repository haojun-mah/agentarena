// Proof that a non-pi harness can put itself in agentarena with nothing but a
// pushed trace.
//
//   node scripts/prove-push.mjs [--port 4477] [--keep]
//
// Starts the real Rust trace server, scripts a fake session against it through
// the real `agentarena emit` (session start, two turns, a tool call, an error,
// a close), then reads it back out of `GET /api/runs`, `GET /api/runs/:id` and
// the built viewer's DOM. Exits 0 only if every assertion holds.
//
// This is a proof, not a fixture: it drives the shipped binary the way a harness
// would, so a break in any hop (payload -> binary -> HTTP -> store -> list ->
// viewer) fails the run rather than hiding in a unit test's stub.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const PORT = Number(arg("--port", "4477"));
const KEEP = argv.includes("--keep");
const URL_BASE = `http://127.0.0.1:${PORT}`;
const VIEWER_PORT = PORT + 1;
const RUN_ID = `demo-harness-${Date.now()}`;
const RUN_NAME = "fake non-pi session";
const WORK = mkdtempSync(join(tmpdir(), "prove-push-"));
const DATA = join(WORK, "data");
const TRACE_FILE = join(WORK, "trace.json");
const BIN = join(ROOT, "agentarena/target/debug/agentarena");

const say = (title) => console.log(`\n\x1b[1m== ${title}\x1b[0m`);
const problems = [];
const check = (label, ok, detail) => {
  if (ok) console.log(`  ok: ${label}`);
  else {
    console.log(`  FAIL: ${label}${detail === undefined ? "" : ` — ${detail}`}`);
    problems.push(label);
  }
};
const eq = (label, actual, wanted) =>
  check(label, JSON.stringify(actual) === JSON.stringify(wanted),
    `got ${JSON.stringify(actual)}, wanted ${JSON.stringify(wanted)}`);

const children = [];
const stop = (child) => {
  if (child && child.exitCode === null) child.kill("SIGKILL");
};
process.on("exit", () => {
  for (const child of children) stop(child);
  if (!KEEP) rmSync(WORK, { recursive: true, force: true });
  else console.log(`kept: data ${DATA} trace ${TRACE_FILE}`);
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (url) => {
  for (let i = 0; i < 200; i += 1) {
    try {
      const res = await fetch(url);
      if (res.ok) return res;
    } catch {}
    await sleep(50);
  }
  throw new Error(`no answer from ${url}`);
};

say("building the binary");
execFileSync("cargo", ["build", "--manifest-path", join(ROOT, "agentarena/Cargo.toml"), "--quiet"], {
  stdio: "inherit",
});
check("the binary is built", existsSync(BIN));

say(`starting the trace server on :${PORT}`);
const server = spawn(BIN, ["--serve", "--port", String(PORT), "--data-dir", DATA], { stdio: "ignore" });
children.push(server);
const health = await (await waitFor(`${URL_BASE}/api/health`)).json();
console.log(`  up: ${JSON.stringify(health)}`);

// One emit = one POST of the whole accumulated trace. That is the protocol's
// live-capture model: the caller keeps the trace in whatever form it likes and
// re-sends it as it grows.
const emit = () => {
  const id = execFileSync(BIN, ["emit", `@${TRACE_FILE}`, "--url", URL_BASE], { encoding: "utf8" });
  return id.trim();
};
const writeTrace = (trace) => writeFileSync(TRACE_FILE, `${JSON.stringify(trace, null, 2)}\n`);
const readTrace = () => JSON.parse(readFileSync(TRACE_FILE, "utf8"));

// A harness-shaped trace: no totals, no traceId, no endedAt, harness "unknown"
// with its own session id. Those are exactly the fields the protocol says the
// server will fill in.
const trace = {
  id: RUN_ID,
  name: RUN_NAME,
  startedAt: Date.now(),
  cwd: "/tmp/not-a-pi-session",
  source: { harness: "unknown", sessionId: `demo-harness/${RUN_ID}` },
  spans: [
    {
      id: "session",
      kind: "agent",
      name: "demo-harness",
      start: Date.now(),
      status: "running",
      attributes: { note: "pushed by scripts/prove-push.mjs" },
    },
  ],
};

say("session start");
writeTrace(trace);
eq("emit prints the run id", emit(), RUN_ID);

say("turn 1: an llm span with usage and a tool call in its content");
{
  const t = readTrace();
  t.spans.push({
    id: "turn-1",
    parentId: "session",
    kind: "llm",
    name: "demo-model",
    start: Date.now(),
    status: "running",
    model: "demo-model",
    provider: "demo",
    usage: { input: 1250, output: 140 },
    content: [
      { type: "text", text: "I will search the repo for the symbol." },
      { type: "toolCall", id: "call-1", name: "grep", arguments: { pattern: "needle" } },
    ],
  });
  writeTrace(t);
  emit();
}

say("the tool call itself, parented under the turn");
{
  const t = readTrace();
  t.spans.push({ id: "tool-1", parentId: "turn-1", kind: "tool", name: "grep", start: Date.now(), status: "running" });
  writeTrace(t);
  emit();
}

say("the tool fails; the turn closes as ok-with-a-failed-child");
{
  const t = readTrace();
  const end = Date.now();
  t.spans = t.spans.map((span) => {
    if (span.id === "tool-1") {
      return {
        ...span,
        end,
        status: "error",
        errorMessage: "grep exited 2: no such file",
        content: [{
          type: "toolResult", toolCallId: "call-1", toolName: "grep",
          text: "grep: needle: No such file or directory", isError: true,
        }],
      };
    }
    if (span.id === "turn-1") return { ...span, end, status: "ok" };
    return span;
  });
  writeTrace(t);
  emit();
}

say("turn 2: a second llm span, no tools, cache read reported");
{
  const t = readTrace();
  const start = Date.now();
  t.spans.push({
    id: "turn-2",
    parentId: "session",
    kind: "llm",
    name: "demo-model",
    start,
    end: start + 300,
    status: "ok",
    model: "demo-model",
    provider: "demo",
    usage: { input: 1400, output: 210, cacheRead: 900 },
    content: [{ type: "text", text: "The path was wrong; here is the corrected command." }],
  });
  writeTrace(t);
  emit();
}

say("session end: everything closed, endedAt set");
{
  const t = readTrace();
  const end = Date.now();
  t.endedAt = end;
  t.spans = t.spans.map((span) => (span.end === null || span.end === undefined ? { ...span, end, status: span.status === "error" ? "error" : "ok" } : span));
  writeTrace(t);
  eq("the final emit prints the same id", emit(), RUN_ID);
}

say("GET /api/runs");
const list = await (await fetch(`${URL_BASE}/api/runs`)).json();
for (const run of list.runs ?? []) {
  console.log(`  ${run.id}  harness=${run.harness}  spans=${run.totals?.spanCount} llm=${run.totals?.llmCalls} ` +
    `tools=${run.totals?.toolCalls} errors=${run.totals?.errors} tokens=${run.totals?.inputTokens}/` +
    `${run.totals?.outputTokens} dur=${run.totals?.durationMs}ms`);
}
if (list.unreadable) console.log(`  unreadable: ${JSON.stringify(list.unreadable)}`);

say("assertions on the listed run");
const listed = (list.runs ?? []).find((run) => run.id === RUN_ID);
check("the pushed run is in GET /api/runs", Boolean(listed));
if (listed) {
  eq("name", listed.name, RUN_NAME);
  eq("harness", listed.harness, "unknown");
  eq("totals.spanCount", listed.totals.spanCount, 4);
  eq("totals.llmCalls", listed.totals.llmCalls, 2);
  eq("totals.toolCalls", listed.totals.toolCalls, 1);
  eq("totals.errors", listed.totals.errors, 1);
  eq("totals.inputTokens", listed.totals.inputTokens, 2650);
  eq("totals.outputTokens", listed.totals.outputTokens, 350);
  check("totals.durationMs is positive", listed.totals.durationMs > 0, listed.totals.durationMs);
  check("endedAt is set after session end", listed.endedAt !== null, listed.endedAt);
}

say(`GET /api/runs/${RUN_ID}`);
const detail = await (await fetch(`${URL_BASE}/api/runs/${RUN_ID}`)).json();
const stored = detail.trace;
const byId = new Map((stored?.spans ?? []).map((span) => [span.id, span]));
console.log(`  spans: ${(stored?.spans ?? []).map((s) => `${s.id}[${s.kind}/${s.status}]`).join(" ")}`);
eq("span count", stored?.spans?.length, 4);
eq("tool-1 is parented under turn-1", byId.get("tool-1")?.parentId, "turn-1");
eq("tool-1 stayed an error", byId.get("tool-1")?.status, "error");
eq("tool-1 kept its errorMessage", byId.get("tool-1")?.errorMessage, "grep exited 2: no such file");
check("turn-1 was closed", typeof byId.get("turn-1")?.end === "number");
// The payload never sent traceId; the server fills it from the run id.
check("every span got its traceId filled in",
  (stored?.spans ?? []).every((span) => span.traceId === stored.id));
check("stored trace has an endedAt", typeof stored?.endedAt === "number");

say("viewer: build, serve, read the DOM");
const dist = join(ROOT, "apps/viewer/dist");
if (!existsSync(join(dist, "index.html"))) {
  // The viewer imports @agentarena/schema from its built dist, so this is the
  // repo's own build order, not a viewer-only build.
  console.log("  building the workspace (no viewer dist yet)");
  execFileSync("pnpm", ["run", "build"], { cwd: ROOT, stdio: "inherit" });
}
const viewer = spawn(BIN, ["--serve", "--port", String(VIEWER_PORT), "--data-dir", DATA, "--viewer", dist], { stdio: "ignore" });
children.push(viewer);
await waitFor(`http://127.0.0.1:${VIEWER_PORT}/api/health`);
// Same data dir, viewer on the same origin: this is the page, not a mock.
const probe = execFileSync("node", [
  join(ROOT, ".probe/viewer-push-proof.mjs"),
  `http://127.0.0.1:${VIEWER_PORT}/`,
  RUN_NAME,
], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const line = probe.split("\n").find((l) => l.startsWith("PROBE pinned "));
check("the viewer probe reported a page", Boolean(line));
if (line) {
  const seen = JSON.parse(line.slice("PROBE pinned ".length));
  console.log(`  sidebar: ${JSON.stringify((seen.items ?? []).slice(0, 6))}`);
  console.log(`  page: ${seen.bodyText} chars of body text`);
  check("the sidebar lists the pushed run", (seen.items ?? []).includes(RUN_NAME), JSON.stringify((seen.items ?? []).slice(0, 8)));
  check("the page rendered, not just booted", seen.bodyText > 200, seen.bodyText);
  check("the pushed run opens when clicked", seen.clicked);
  check("the viewer switched to the timeline", seen.switched);
  check("the failed tool span can be selected", seen.selected);
  console.log(`  spans drawn in the timeline: ${JSON.stringify(seen.spanTitles)}`);
  check("the timeline draws the pushed spans",
    ["demo-harness", "demo-model", "grep"].every((name) => (seen.spanTitles ?? []).includes(name)));
  // The error hop that is easiest to lose in a push path: a failed tool call
  // has to arrive in the UI as a failed tool call, not a quiet success.
  check("the failed tool call still reads as a failure in the UI", seen.errorText);
}
stop(viewer);

say(problems.length ? `FAIL: ${problems.length} assertion(s) failed` : "PASS: a non-pi session, pushed as spans, listed and rendered");
process.exit(problems.length ? 1 : 0);

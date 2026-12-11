// Candidate defect: DELETE /api/runs/<id> reports 404 run_not_found for every
// delete failure, because deleteRun() swallows all errors into `false`. GET on
// the same run distinguishes missing from unreadable. Drive the real server.
import { mkdtemp, mkdir, writeFile, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../packages/server/src/server.ts";

const dataDir = await mkdtemp(join(tmpdir(), "agentarena-probe18-"));
const server = await startServer({ port: 0, dataDir, host: "127.0.0.1" });
const runs = join(dataDir, "runs");
await mkdir(runs, { recursive: true });

const trace = (id) => ({
  id, name: id, startedAt: 1000, endedAt: 2000, spans: [],
  totals: { spanCount: 0, llmCalls: 0, toolCalls: 0, errors: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: 0, busyMs: 0, durationMs: 1000 },
});
await writeFile(join(runs, "locked.json"), JSON.stringify(trace("locked")));

const call = async (path, init) => {
  const r = await fetch(server.url + path, init);
  return { status: r.status, body: await r.json().catch(() => null) };
};

console.log("GET before:", JSON.stringify(await call("/api/runs/locked")));
await chmod(runs, 0o555); // unlink needs write permission on the directory
console.log("DELETE while dir is read-only:", JSON.stringify(await call("/api/runs/locked", { method: "DELETE" })));
console.log("GET after (file still there):", (await call("/api/runs/locked")).status);
await chmod(runs, 0o755);
await server.close();
await rm(dataDir, { recursive: true, force: true });

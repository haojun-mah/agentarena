import { adaptSession } from "../packages/pi-trace/dist/adapt.js";
// Same chain shape as probe5, but the pi adapter's own span ids: check depth of the span tree.
function session(n) {
  const entries = [{ type: "header", version: 3, id: "sess", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/tmp/x" }];
  let prev = null;
  for (let i = 0; i < n; i++) {
    const id = `m${i}`;
    entries.push({ type: "message", id, parentId: prev, timestamp: new Date(1700000000000 + i * 10).toISOString(),
      message: { role: "assistant", content: [{ type: "text", text: `answer ${i}` }], usage: { input: 10, output: 5 } } });
    prev = id;
  }
  return { header: entries[0], entries, badLines: 0 };
}
for (const n of [1000, 3000, 6000, 12000]) {
  const { trace } = adaptSession(session(n), { file: "s.jsonl" });
  const byId = new Map(trace.spans.map(s => [s.id, s]));
  let maxDepth = 0;
  for (const s of trace.spans) { let d = 0, cur = s; const seen = new Set(); while (cur && cur.parentId !== null && !seen.has(cur.id)) { seen.add(cur.id); cur = byId.get(cur.parentId); d++; } if (d > maxDepth) maxDepth = d; }
  let verdict = "ok";
  const { buildForest, flattenForest, buildTimelineRows, buildGraph } = await import("../packages/schema/dist/tree.js");
  for (const [name, fn] of [["buildForest", buildForest], ["flattenForest", (s) => flattenForest(buildForest(s))], ["buildTimelineRows", buildTimelineRows], ["buildGraph", buildGraph]]) {
    try { fn(trace.spans); } catch (e) { verdict = `THREW in ${name}: ${e.constructor.name}`; break; }
  }
  console.log(`entries=${n} spans=${trace.spans.length} maxDepth=${maxDepth} -> ${verdict}`);
}

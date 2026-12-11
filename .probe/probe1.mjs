import { buildForest, flattenForest, buildTimelineRows, buildGraph, validateSpans, refreshTrace } from "../packages/schema/dist/tree.js";
const N = 20000;
const spans = [];
for (let i = 0; i < N; i++) {
  spans.push({ traceId: "t", id: `s${i}`, parentId: i === 0 ? null : `s${i-1}`, kind: "llm", name: `s${i}`, start: i, end: i+1, status: "ok" });
}
const which = process.argv[2];
try {
  if (which === "forest") { const f = buildForest(spans); console.log("buildForest ok roots=", f.length); }
  if (which === "flatten") { const f = buildForest(spans); const flat = flattenForest(f); console.log("flattenForest ok", flat.length); }
  if (which === "timeline") { const r = buildTimelineRows(spans); console.log("buildTimelineRows ok", r.length); }
  if (which === "graph") { const g = buildGraph(spans); console.log("buildGraph ok", g.nodes.length); }
  if (which === "validate") { const v = validateSpans(spans); console.log("validateSpans ok", v.spans.length, v.issues.length); }
  if (which === "refresh") { const t = refreshTrace({ id: "t", startedAt: 0, endedAt: null, spans, totals: {} }); console.log("refreshTrace ok", t.totals.spanCount); }
} catch (e) { console.log(which, "THREW:", e.constructor.name, e.message.slice(0,80)); }

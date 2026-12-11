import { readFileSync } from "node:fs";
import { adaptSession, parseSessionText } from "../packages/pi-trace/dist/adapt.js";
import { buildForest, flattenForest, buildTimelineRows, buildGraph, validateSpans } from "../packages/schema/dist/tree.js";
const file = process.argv[2];
const raw = parseSessionText(readFileSync(file, "utf8"));
console.log("entries", raw.entries.length, "header.version", raw.header?.version);
const t0 = Date.now();
const adapted = adaptSession(raw, { file });
console.log("adapt ms", Date.now()-t0, "spans", adapted.trace.spans.length, "skipped", adapted.skipped.length);
const depths = new Map(); let maxDepth = 0;
for (const s of adapted.trace.spans) { let d = 0, cur = s; const byId = new Map(adapted.trace.spans.map(x=>[x.id,x])); }
const byId = new Map(adapted.trace.spans.map(x=>[x.id,x]));
for (const s of adapted.trace.spans) { let d=0, cur=s; const seen=new Set(); while (cur && cur.parentId!==null && !seen.has(cur.id)) { seen.add(cur.id); cur = byId.get(cur.parentId); d++; } if (d>maxDepth) maxDepth=d; }
console.log("max depth", maxDepth);
for (const [name, fn] of [["buildForest", buildForest], ["flatten", (s)=>flattenForest(buildForest(s))], ["timeline", buildTimelineRows], ["graph", buildGraph]]) {
  try { const r = fn(adapted.trace.spans); console.log(name, "ok", Array.isArray(r)?r.length:""); } catch (e) { console.log(name, "THREW", e.constructor.name); }
}

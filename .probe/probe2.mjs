import { validateSpans, buildForest } from "../packages/schema/dist/tree.js";
const N = 20000;
// deepest-first ordering: orphan-ish, each parent is the NEXT span, so a naive
// recursive parent walk starts at the deepest node.
const spans = [];
for (let i = 0; i < N; i++) {
  spans.push({ traceId: "t", id: `s${i}`, parentId: i === 0 ? null : `s${i-1}`, kind: "llm", name: `s${i}`, start: i + 1, end: i + 2, status: "ok" });
}
spans.reverse();
try { const v = validateSpans(spans); console.log("validateSpans(deepest-first) ok", v.spans.length, "issues", v.issues.length); }
catch (e) { console.log("validateSpans(deepest-first) THREW:", e.constructor.name, e.message.slice(0,60)); }

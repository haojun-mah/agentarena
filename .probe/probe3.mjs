import { buildForest } from "../packages/schema/dist/tree.js";
const mk = (n) => Array.from({length:n}, (_,i)=>({traceId:"t", id:`s${i}`, parentId: i===0?null:`s${i-1}`, kind:"llm", name:`s${i}`, start:i, end:i+1, status:"ok"}));
let lo = 100, hi = 20000, bad = null;
while (lo < hi) {
  const mid = Math.floor((lo+hi)/2);
  let ok = true;
  try { buildForest(mk(mid)); } catch { ok = false; }
  if (ok) lo = mid+1; else hi = mid;
}
console.log("first failing depth =", lo);
for (const d of [lo-1, lo]) {
  try { buildForest(mk(d)); console.log(d, "ok"); } catch (e) { console.log(d, "THREW", e.constructor.name); }
}

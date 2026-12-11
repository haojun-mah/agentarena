import { runSpec } from "../packages/arena/dist/runner.js";
import { memorySink } from "../packages/arena/dist/spans.js";
import { validateSpec } from "../packages/schema/dist/arena.js";

const n = (id, kind, extra = {}) => ({ id, kind, title: id, ...extra });
const e = (source, target, kind = "next") => ({ id: `${source}-${target}`, source, target, kind });
// outer loop 2 rounds, inner loop 3 rounds => the graph says search runs 6 times
const spec = {
  id: "nested", name: "nested loops", createdAt: 0, updatedAt: 0,
  nodes: [
    n("in", "input"),
    n("outer", "loop", { maxRounds: 2 }),
    n("inner", "loop", { maxRounds: 3 }),
    n("s", "search", { config: { limit: 1 } }),
    n("out", "output", { prompt: "answer {{findings}}" }),
  ],
  edges: [e("in", "outer"), e("outer", "inner"), e("inner", "s"), e("s", "inner", "feedback"), e("outer", "out")],
};
console.log("validateSpec:", validateSpec(spec).map(i => `${i.severity}: ${i.message}`));
let searches = 0;
const model = { id: "m", async complete() { return { text: "x" }; } };
const search = { id: "s", async search() { searches += 1; return [{ title: "t", url: "https://e.test", snippet: "s" }]; } };
const sink = memorySink();
const r = await runSpec({ spec, goal: "g", drivers: { model, search }, sink, traceId: "t" });
console.log("rounds reported:", r.rounds, "nodesRun:", r.nodesRun, "searches executed:", searches, "(graph implies 6)");
console.log("loop spans:", sink.spans.filter(s => s.kind === "loop").map(s => `${s.name} maxRounds=${s.attributes?.maxRounds} rounds=${s.attributes?.roundsCompleted}`));
console.log("round spans:", sink.spans.filter(s => s.kind === "node").map(s => `${s.name}@${s.parentId}`));

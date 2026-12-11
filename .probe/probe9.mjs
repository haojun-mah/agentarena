import { runSpec } from "../packages/arena/dist/runner.js";
import { memorySink } from "../packages/arena/dist/spans.js";
import { defaultResearchSpec } from "../packages/schema/dist/arena.js";

const n = (id, kind, extra = {}) => ({ id, kind, title: id, ...extra });
const e = (source, target, kind = "next") => ({ id: `${source}-${target}`, source, target, kind });
const big = {
  id: "big", name: "big loop", createdAt: 0, updatedAt: 0,
  nodes: [
    n("in", "input"),
    n("lp", "loop", { maxRounds: 40 }),
    n("s", "search", { config: { limit: 1 } }),
    n("out", "output", { prompt: "answer" }),
  ],
  edges: [e("in", "lp"), e("lp", "s"), e("s", "lp", "feedback"), e("lp", "out")],
};
const model = { id: "m", async complete() { return { text: "x" }; } };
const search = { id: "s", async search() { return []; } };
const sink = memorySink();
const r = await runSpec({ spec: big, goal: "g", drivers: { model, search }, sink, traceId: "t" });
console.log("declared 40 rounds -> rounds actually run:", r.rounds);
const loopSpan = sink.spans.find(s => s.kind === "loop");
console.log("loop span attributes:", JSON.stringify(loopSpan?.attributes));
console.log("round spans:", sink.spans.filter(s => s.kind === "node").length);

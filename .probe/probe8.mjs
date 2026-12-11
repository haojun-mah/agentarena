import { runSpec } from "../packages/arena/dist/runner.js";
import { memorySink } from "../packages/arena/dist/spans.js";

const n = (id, kind, extra = {}) => ({ id, kind, title: id, ...extra });
const e = (source, target, kind = "next") => ({ id: `${source}-${target}`, source, target, kind });
const spec = {
  id: "s", name: "cyclic graph", createdAt: 0, updatedAt: 0,
  nodes: [
    n("in", "input"),
    n("a", "search", { config: { limit: 1 } }),
    n("b", "analyse", { prompt: "extract {{results}}" }),
    n("out", "output", { prompt: "answer {{findings}}" }),
  ],
  edges: [e("in", "a"), e("a", "b"), e("b", "a"), e("in", "out")],
};
const model = { id: "m", async complete() { return { text: "MODEL RAN" }; } };
const search = { id: "s", async search() { return [{ title: "t", url: "https://e.test", snippet: "sn" }]; } };
const sink = memorySink();
const result = await runSpec({ spec, goal: "g", drivers: { model, search }, sink, traceId: "t1" });
console.log("result:", JSON.stringify({ nodesRun: result.nodesRun, errors: result.errors, answer: result.answer }));
console.log("spans:", sink.spans.map(s => `${s.kind}:${s.name}:${s.status}`));
console.log("node spans that exist:", sink.spans.filter(s => s.attributes?.arenaNodeId).map(s => s.attributes.arenaNodeId));

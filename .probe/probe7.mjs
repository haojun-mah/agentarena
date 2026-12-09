import { executionOrder, validateSpec, defaultResearchSpec } from "../packages/schema/dist/arena.js";

function spec(nodes, edges) {
  return { id: "s", name: "s", nodes, edges, createdAt: 0, updatedAt: 0 };
}
const n = (id, kind, extra = {}) => ({ id, kind, title: id, ...extra });
const e = (source, target, kind = "next") => ({ id: `${source}-${target}`, source, target, kind });

// A: a cycle among next edges downstream of input
const cyc = spec(
  [n("in", "input"), n("a", "analyse", { prompt: "x" }), n("b", "analyse", { prompt: "x" }), n("out", "output", { prompt: "x" })],
  [e("in", "a"), e("a", "b"), e("b", "a"), e("in", "out")],
);
console.log("A cycle: validateSpec errors =", validateSpec(cyc).filter(i => i.severity === "error").map(i => i.message));
console.log("A cycle: executionOrder =", executionOrder(cyc).map(x => x.id), "of", cyc.nodes.length);

// A2: same, with the cycle's edges marked feedback (should be fine)
const fb = spec(
  [n("in", "input"), n("a", "analyse", { prompt: "x" }), n("out", "output", { prompt: "x" })],
  [e("in", "a"), e("a", "in", "feedback"), e("in", "out")],
);
console.log("A2 feedback: order =", executionOrder(fb).map(x => x.id));

// B: maxRounds above the hard limit
const big = spec(
  [n("in", "input"), n("loop", "loop", { maxRounds: 40 }), n("s", "search", { config: { limit: 1 } }), n("out", "output", { prompt: "x" })],
  [e("in", "loop"), e("loop", "s"), e("loop", "out")],
);
console.log("B maxRounds 40: validateSpec issues =", validateSpec(big).map(i => `${i.severity}:${i.message}`));

// C: nested loop
const nested = spec(
  [n("in", "input"), n("outer", "loop", { maxRounds: 2 }), n("inner", "loop", { maxRounds: 2 }), n("s", "search", { config: { limit: 1 } }), n("out", "output", { prompt: "x" })],
  [e("in", "outer"), e("outer", "inner"), e("inner", "s"), e("outer", "out")],
);
console.log("C nested: validateSpec =", validateSpec(nested).map(i => `${i.severity}:${i.message}`));
console.log("C nested: order =", executionOrder(nested).map(x => x.id));

// D: default spec sanity
const d = defaultResearchSpec(0);
console.log("D default: order =", executionOrder(d).map(x => x.id), "issues =", validateSpec(d).length);

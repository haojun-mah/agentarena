import { describe, expect, it } from "vitest";
import {
  defaultResearchSpec,
  executionOrder,
  validateSpec,
  type ArenaSpec,
  type SpecNode,
} from "../src/arena.js";

function node(id: string, kind: SpecNode["kind"], extra: Partial<SpecNode> = {}): SpecNode {
  return { id, kind, title: id, ...extra };
}

function spec(nodes: SpecNode[], edges: ArenaSpec["edges"]): ArenaSpec {
  return { id: "g", name: "test", nodes, edges, createdAt: 0, updatedAt: 0 };
}

describe("validateSpec", () => {
  it("accepts the default research graph", () => {
    expect(validateSpec(defaultResearchSpec(1_700_000_000_000))).toEqual([]);
  });

  it("requires an input and an output node", () => {
    const issues = validateSpec(spec([node("a", "plan", { prompt: "x" })], []));
    const messages = issues.map((i) => i.message);
    expect(messages).toContain("Graph has no input node to start from");
    expect(messages).toContain("Graph has no output node to collect the answer");
  });

  it("rejects a loop with no rounds", () => {
    const issues = validateSpec(
      spec(
        [node("in", "input"), node("lp", "loop", { maxRounds: 0 }), node("out", "output", { prompt: "x" })],
        [
          { id: "e1", source: "in", target: "lp" },
          { id: "e2", source: "lp", target: "out" },
        ],
      ),
    );
    expect(issues).toContainEqual({
      severity: "error",
      message: 'Loop "lp" needs maxRounds of at least 1',
      nodeId: "lp",
    });
  });

  it("warns about model-backed nodes with no prompt", () => {
    const issues = validateSpec(
      spec(
        [node("in", "input"), node("an", "analyse"), node("out", "output", { prompt: "x" })],
        [
          { id: "e1", source: "in", target: "an" },
          { id: "e2", source: "an", target: "out" },
        ],
      ),
    );
    expect(issues.map((i) => i.message)).toContain('"an" has no prompt; it will use the default');
  });

  it("flags nodes the input cannot reach", () => {
    const issues = validateSpec(
      spec(
        [node("in", "input"), node("out", "output", { prompt: "x" }), node("orphan", "search")],
        [
          { id: "e1", source: "in", target: "out" },
          { id: "e2", source: "orphan", target: "out" },
        ],
      ),
    );
    expect(issues).toContainEqual({
      severity: "warning",
      message: '"orphan" is unreachable from the input node',
      nodeId: "orphan",
    });
  });

  it("flags edges pointing at missing nodes", () => {
    const issues = validateSpec(
      spec(
        [node("in", "input"), node("out", "output", { prompt: "x" })],
        [
          { id: "e1", source: "in", target: "out" },
          { id: "e2", source: "ghost", target: "out" },
        ],
      ),
    );
    expect(issues.map((i) => i.message)).toContain("Edge e2 references a missing node");
  });
});

describe("executionOrder", () => {
  it("starts at the input node and follows next edges", () => {
    const order = executionOrder(defaultResearchSpec(0)).map((n) => n.id);
    expect(order[0]).toBe("input-1");
    expect(order.indexOf("plan-1")).toBeLessThan(order.indexOf("loop-1"));
    expect(order.indexOf("loop-1")).toBeLessThan(order.indexOf("search-1"));
    expect(order.indexOf("search-1")).toBeLessThan(order.indexOf("analyse-1"));
    expect(order.indexOf("analyse-1")).toBeLessThan(order.indexOf("output-1"));
  });

  it("ignores feedback edges so a loop body still orders topologically", () => {
    // analyse -> loop is a feedback edge; if it counted as a dependency the
    // cycle would leave analyse out of the ordering entirely.
    const order = executionOrder(defaultResearchSpec(0)).map((n) => n.id);
    expect(order).toHaveLength(6);
    expect(order).toContain("analyse-1");
  });

  it("preserves every node exactly once", () => {
    const order = executionOrder(defaultResearchSpec(0)).map((n) => n.id);
    expect(new Set(order).size).toBe(order.length);
  });
});

describe("next-edge cycles", () => {
  // A backward edge is how you repeat part of a graph, and the composer invites
  // it — but only when the edge is marked `feedback`. Drawn as a plain `next`
  // edge it is a cycle, and both the validator and the ordering used to accept
  // it silently: reachability still found every node, and Kahn's algorithm
  // simply never emitted the ones on the cycle, so the run did less than the
  // graph said and reported no error.
  const cyclic = (): ArenaSpec =>
    spec(
      [
        node("in", "input"),
        node("a", "analyse", { prompt: "x" }),
        node("b", "analyse", { prompt: "x" }),
        node("out", "output", { prompt: "x" }),
      ],
      [
        { id: "e1", source: "in", target: "a" },
        { id: "e2", source: "a", target: "b" },
        { id: "e3", source: "b", target: "a" },
        { id: "e4", source: "in", target: "out" },
      ],
    );

  it("reports a cycle among next edges as an error", () => {
    const issues = validateSpec(cyclic());
    const cycle = issues.find((i) => i.message.includes("cycle"));
    expect(cycle).toBeDefined();
    expect(cycle?.severity).toBe("error");
  });

  it("names the nodes on the cycle, in order, and says how to fix it", () => {
    const issue = validateSpec(cyclic()).find((i) => i.message.includes("cycle"));
    // The report has to be actionable: a user who drew a->b->a needs to see
    // which edge is the one to mark, not just the word "cycle".
    expect(issue?.message).toContain("a → b → a");
    expect(issue?.message).toContain("feedback");
    expect(issue?.nodeId).toBe("a");
  });

  it("does not report a cycle for the same graph with a feedback edge", () => {
    const ok = spec(
      [
        node("in", "input"),
        node("a", "analyse", { prompt: "x" }),
        node("out", "output", { prompt: "x" }),
      ],
      [
        { id: "e1", source: "in", target: "a" },
        { id: "e2", source: "a", target: "in", kind: "feedback" },
        { id: "e3", source: "in", target: "out" },
      ],
    );
    expect(validateSpec(ok)).toEqual([]);
    expect(executionOrder(ok).map((n) => n.id)).toEqual(["in", "a", "out"]);
  });

  it("reports a self-edge as a cycle of one node", () => {
    const selfLoop = spec(
      [node("in", "input"), node("a", "analyse", { prompt: "x" }), node("out", "output", { prompt: "x" })],
      [
        { id: "e1", source: "in", target: "a" },
        { id: "e2", source: "a", target: "a" },
        { id: "e3", source: "a", target: "out" },
      ],
    );
    const issue = validateSpec(selfLoop).find((i) => i.message.includes("cycle"));
    expect(issue?.message).toContain("a → a");
    expect(issue?.severity).toBe("error");
  });

  it("reports every cycle separately, not just the first", () => {
    const two = spec(
      [
        node("in", "input"),
        node("a", "analyse", { prompt: "x" }),
        node("b", "analyse", { prompt: "x" }),
        node("out", "output", { prompt: "x" }),
      ],
      [
        { id: "e1", source: "in", target: "a" },
        { id: "e2", source: "a", target: "b" },
        { id: "e3", source: "b", target: "a" },
        { id: "e4", source: "b", target: "out" },
        { id: "e5", source: "out", target: "b" },
      ],
    );
    const cycles = validateSpec(two).filter((i) => i.message.includes("cycle"));
    expect(cycles).toHaveLength(2);
  });
});

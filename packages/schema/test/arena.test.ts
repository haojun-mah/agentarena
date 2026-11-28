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

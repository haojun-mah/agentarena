import { describe, expect, it } from "vitest";
import {
  MAX_LOOP_PASSES,
  defaultResearchSpec,
  executionOrder,
  loopPasses,
  nodeLimit,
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

describe("loop passes", () => {
  // A loop's cost is `maxRounds` multiplied by every loop around it: two outer
  // rounds of a three-round inner loop is six passes over the inner body. The
  // runner capped a run at twelve passes and silently clamped to that number, so
  // a graph declaring 40 rounds ran 12 and said nothing, and a nested loop did
  // not multiply at all (its body ran once per outer round, flat).
  const loop = (id: string, maxRounds: number): SpecNode => node(id, "loop", { maxRounds });
  const nested = (outer: number, inner: number): ArenaSpec =>
    spec(
      [
        node("in", "input"),
        loop("outer", outer),
        loop("inner", inner),
        node("s", "search", { config: { limit: 1 } }),
        node("out", "output", { prompt: "x" }),
      ],
      [
        { id: "e1", source: "in", target: "outer" },
        { id: "e2", source: "outer", target: "inner" },
        { id: "e3", source: "inner", target: "s" },
        { id: "e4", source: "s", target: "inner", kind: "feedback" },
        { id: "e5", source: "outer", target: "out" },
      ],
    );

  it("multiplies a nested loop's rounds by every loop around it", () => {
    expect(loopPasses(nested(2, 3))).toBe(6);
    expect(loopPasses(nested(2, 1))).toBe(2);
    expect(loopPasses(nested(3, 4))).toBe(12);
  });

  it("reports the passes of a single loop as its own rounds", () => {
    expect(loopPasses(defaultResearchSpec(0))).toBe(2);
  });

  it("accepts a graph that stays inside the cap", () => {
    expect(validateSpec(nested(3, 4)).filter((i) => i.severity === "error")).toEqual([]);
  });

  it("rejects nested rounds that multiply past the cap, naming the chain", () => {
    const issue = validateSpec(nested(2, 12)).find((i) => i.message.includes("24"));
    expect(issue?.severity).toBe("error");
    // The report must show the multiplication, not just the total: the fix is in
    // one of the two numbers and the user has to know which loops are involved.
    expect(issue?.message).toContain("2 (outer) × 12 (inner)");
    expect(issue?.message).toContain(String(MAX_LOOP_PASSES));
    expect(issue?.nodeId).toBe("inner");
  });

  it("rejects a single loop that declares more rounds than a run may take", () => {
    // This is the silent clamp: maxRounds 40 used to run 12 with no error.
    const issue = validateSpec(nested(1, 40)).find((i) => i.message.includes("40"));
    expect(issue?.severity).toBe("error");
    expect(issue?.message).toContain(String(MAX_LOOP_PASSES));
    expect(issue?.nodeId).toBe("inner");
  });
});

describe("a node's collection limit is a whole number of items", () => {
  /**
   * The composer offers "search limit" as a plain field, so a spec can declare
   * anything a person typed. The runner used to read it with `Number(...)` and
   * feed it to `slice`, where -1 silently drops the last result and NaN drops
   * all of them: a fetch node declaring `limit: -1` read 9 pages of a 10-result
   * set, `limit: "abc"` read none, and both runs reported no error.
   */
  function withLimit(limit: unknown): ArenaSpec {
    return spec(
      [
        node("in", "input"),
        node("search", "search", { config: { limit } }),
        node("out", "output", { prompt: "answer" }),
      ],
      [
        { id: "e1", source: "in", target: "search", kind: "next" },
        { id: "e2", source: "search", target: "out", kind: "next" },
      ],
    );
  }

  it("accepts whole numbers and floors a fractional one", () => {
    const nodeOf = (limit: unknown) => withLimit(limit).nodes[1]!;
    expect(nodeLimit(nodeOf(3))).toBe(3);
    expect(nodeLimit(nodeOf("3"))).toBe(3);
    expect(nodeLimit(nodeOf(2.9))).toBe(2);
    expect(nodeLimit(nodeOf(" 7 "))).toBe(7);
  });

  it("returns null for an empty field, so the caller's default applies", () => {
    const nodeOf = (limit: unknown) => withLimit(limit).nodes[1]!;
    // "" and "   " are "not filled in", not "collect nothing": Number("") is 0,
    // which would have made an empty box silently change the run.
    expect(nodeLimit(nodeOf(""))).toBeNull();
    expect(nodeLimit(nodeOf("   "))).toBeNull();
    expect(nodeLimit(nodeOf(undefined))).toBeNull();
    expect(nodeLimit(nodeOf(null))).toBeNull();
  });

  it("returns null for a limit no run could honour", () => {
    const nodeOf = (limit: unknown) => withLimit(limit).nodes[1]!;
    expect(nodeLimit(nodeOf("abc"))).toBeNull();
    expect(nodeLimit(nodeOf(-1))).toBeNull();
    expect(nodeLimit(nodeOf(0))).toBeNull();
    expect(nodeLimit(nodeOf(0.5))).toBeNull();
    expect(nodeLimit(nodeOf(Infinity))).toBeNull();
  });

  it("rejects an unusable limit at validation time, naming the node", () => {
    // Validation is where the composer can show it while the graph is drawn; the
    // runner must never be the first thing to notice.
    const issue = validateSpec(withLimit("abc")).find((i) => i.message.includes("limit"));
    expect(issue?.severity).toBe("error");
    expect(issue?.nodeId).toBe("search");
    expect(issue?.message).toContain('"search" has limit "abc"');
  });

  it("says nothing about a limit it can honour, or one left empty", () => {
    expect(validateSpec(withLimit(3)).filter((i) => i.message.includes("limit"))).toEqual([]);
    expect(validateSpec(withLimit("")).filter((i) => i.message.includes("limit"))).toEqual([]);
    expect(validateSpec(withLimit(-1)).some((i) => i.message.includes("limit"))).toBe(true);
  });
});


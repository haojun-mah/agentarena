import { describe, expect, it } from "vitest";
import {
  ancestorsOf,
  buildForest,
  buildGraph,
  buildTimelineRows,
  computeTotals,
  flattenForest,
  refreshTrace,
  subtreeOf,
  validateSpans,
} from "../src/tree.js";
import { SPAN_KINDS, SPAN_STATUSES, type Span, type Trace } from "../src/types.js";

function span(partial: Partial<Span> & Pick<Span, "id" | "start">): Span {
  return {
    traceId: "t1",
    parentId: null,
    kind: "tool",
    name: partial.id,
    end: partial.start + 10,
    status: "ok",
    ...partial,
  };
}

const tree: Span[] = [
  span({ id: "root", start: 1000, end: 2000, kind: "agent" }),
  span({ id: "a", parentId: "root", start: 1100, end: 1400, kind: "llm" }),
  span({ id: "b", parentId: "root", start: 1500, end: 1900, kind: "tool" }),
  span({ id: "b1", parentId: "b", start: 1600, end: 1700, kind: "tool" }),
];

describe("buildForest", () => {
  it("nests spans by parentId and sorts by start", () => {
    const forest = buildForest([...tree].reverse());
    expect(forest).toHaveLength(1);
    expect(forest[0]!.span.id).toBe("root");
    expect(forest[0]!.children.map((c) => c.span.id)).toEqual(["a", "b"]);
    expect(forest[0]!.children[1]!.children[0]!.span.id).toBe("b1");
    expect(forest[0]!.children[1]!.children[0]!.depth).toBe(2);
  });

  it("treats missing parents as roots instead of crashing", () => {
    const forest = buildForest([span({ id: "x", parentId: "gone", start: 1 })]);
    expect(forest.map((n) => n.span.id)).toEqual(["x"]);
  });
});

describe("flattenForest", () => {
  it("returns depth-first start order", () => {
    const flat = flattenForest(buildForest(tree));
    expect(flat.map((n) => n.span.id)).toEqual(["root", "a", "b", "b1"]);
  });
});

describe("buildTimelineRows", () => {
  it("assigns one lane per parent", () => {
    const rows = buildTimelineRows(tree);
    const lanes = Object.fromEntries(rows.map((r) => [r.span.id, r.lane]));
    expect(lanes.a).toBe(lanes.b);
    expect(lanes.b1).not.toBe(lanes.a);
    expect(rows.map((r) => r.depth)).toEqual([0, 1, 1, 2]);
  });
});

describe("buildGraph", () => {
  it("emits child edges plus explicit links", () => {
    const graph = buildGraph(tree, [{ from: "a", to: "b", kind: "retry", label: "retry 1" }]);
    expect(graph.nodes).toHaveLength(4);
    const child = graph.edges.filter((e) => e.kind === "child");
    expect(child).toHaveLength(3);
    const retry = graph.edges.find((e) => e.kind === "retry");
    expect(retry).toMatchObject({ source: "a", target: "b", label: "retry 1" });
  });

  it("drops links pointing at absent spans", () => {
    const graph = buildGraph(tree, [{ from: "a", to: "nope", kind: "reference" }]);
    expect(graph.edges.some((e) => e.kind === "reference")).toBe(false);
  });
});

describe("validateSpans", () => {
  it("drops duplicate ids and reports them", () => {
    const { spans, issues } = validateSpans([
      span({ id: "dup", start: 1 }),
      span({ id: "dup", start: 2 }),
    ]);
    expect(spans).toHaveLength(1);
    expect(issues.some((i) => i.code === "duplicate-id")).toBe(true);
  });

  it("flags orphans and negative durations", () => {
    const { issues } = validateSpans([
      span({ id: "orphan", parentId: "missing", start: 10 }),
      span({ id: "backwards", start: 100, end: 50 }),
    ]);
    expect(issues.map((i) => i.code).sort()).toEqual(["negative-duration", "orphan-span"]);
  });

  it("detects parent cycles", () => {
    const { issues } = validateSpans([
      span({ id: "x", parentId: "y", start: 1 }),
      span({ id: "y", parentId: "x", start: 2 }),
    ]);
    expect(issues.some((i) => i.code === "cycle-detected")).toBe(true);
  });

  it("reports an empty trace", () => {
    expect(validateSpans([]).issues.map((i) => i.code)).toEqual(["empty-trace"]);
  });
});

describe("computeTotals", () => {
  it("counts kinds, errors, tokens and duration", () => {
    const spans = [
      span({
        id: "root",
        start: 1000,
        end: 2000,
        kind: "agent",
      }),
      span({
        id: "llm1",
        parentId: "root",
        start: 1100,
        end: 1500,
        kind: "llm",
        usage: { input: 100, output: 50, totalTokens: 150, cost: 0.25 },
      }),
      span({
        id: "tool1",
        parentId: "root",
        start: 1600,
        end: 1900,
        kind: "tool",
        status: "error",
      }),
    ];
    const totals = computeTotals(spans);
    expect(totals).toMatchObject({
      spanCount: 3,
      llmCalls: 1,
      toolCalls: 1,
      errors: 1,
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
      cost: 0.25,
      durationMs: 1000,
      // root agent (500ms) is an envelope and must not be double-counted;
      // work = llm 400 + tool 300.
      busyMs: 700,
    });
  });

  it("counts overlapping work once so busy time never exceeds wall clock", () => {
    const base = { traceId: "t", parentId: null, end: null, status: "ok" as const };
    const spans: Span[] = [
      { ...base, id: "a", kind: "tool", name: "a", start: 0, end: 1000 },
      { ...base, id: "b", kind: "tool", name: "b", start: 500, end: 1500 },
      { ...base, id: "c", kind: "tool", name: "c", start: 1500, end: 2000 },
      { ...base, id: "root", kind: "agent", name: "root", start: 0, end: 2000 },
    ];
    expect(computeTotals(spans).busyMs).toBe(2000);
  });

  it("fills totalTokens from input+output when absent, without double counting", () => {
    const totals = computeTotals([
      span({ id: "l", start: 1, kind: "llm", usage: { input: 10, output: 5 } }),
    ]);
    expect(totals.totalTokens).toBe(15);
  });

  it("leaves duration at zero for a single point span", () => {
    expect(computeTotals([span({ id: "p", start: 5, end: 5 })]).durationMs).toBe(0);
  });
});

describe("refreshTrace", () => {
  it("recomputes endedAt and totals", () => {
    const trace: Trace = {
      id: "t",
      name: "t",
      startedAt: 1000,
      endedAt: null,
      source: { harness: "unknown" },
      spans: tree,
      links: [],
      issues: [],
      totals: {
        spanCount: 0,
        llmCalls: 0,
        toolCalls: 0,
        errors: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cost: 0,
        durationMs: 0,
        busyMs: 0,
      },
    };
    const refreshed = refreshTrace(trace);
    expect(refreshed.endedAt).toBe(2000);
    expect(refreshed.totals.spanCount).toBe(4);
  });
});

describe("ancestorsOf / subtreeOf", () => {
  it("walks up nearest-first and stops at cycles", () => {
    const byId = new Map(tree.map((s) => [s.id, s]));
    expect(ancestorsOf(byId.get("b1")!, byId).map((s) => s.id)).toEqual(["b", "root"]);
  });

  it("collects a subtree", () => {
    expect(subtreeOf("b", tree).map((s) => s.id)).toEqual(["b", "b1"]);
  });

  it("orders children by start time, like the tree above it", () => {
    const unsorted = [
      span({ id: "p", start: 0, end: 100 }),
      span({ id: "late", parentId: "p", start: 60, end: 70 }),
      span({ id: "early", parentId: "p", start: 10, end: 20 }),
    ];
    expect(subtreeOf("p", unsorted).map((s) => s.id)).toEqual(["p", "early", "late"]);
  });

  it("survives a cyclic parent chain instead of recursing forever", () => {
    const cyclic = [
      span({ id: "a", start: 0, parentId: "b" }),
      span({ id: "b", start: 1, parentId: "a" }),
    ];
    expect(subtreeOf("a", cyclic).map((s) => s.id)).toEqual(["a", "b"]);
  });

  it("stays linear on a wide, deep trace", () => {
    // A 20k-span chain is where the old `spans.find` per node showed up as
    // seconds of blocked main thread (20k * 20k comparisons). A generous bound
    // keeps the test about the complexity, not the machine.
    const chain: Span[] = [];
    for (let i = 0; i < 20_000; i += 1) {
      chain.push(span({ id: `s${i}`, parentId: i === 0 ? null : `s${i - 1}`, start: i, end: i + 1 }));
    }
    const startedAt = performance.now();
    const got = subtreeOf("s0", chain);
    const elapsed = performance.now() - startedAt;
    expect(got).toHaveLength(20_000);
    expect(elapsed).toBeLessThan(1500);
  });
});

describe("validateSpans kind and status", () => {
  it("flags a kind outside SPAN_KINDS but keeps the span", () => {
    const { spans, issues } = validateSpans([
      span({ id: "odd", kind: "telepathy" as never, start: 1 }),
    ]);
    const issue = issues.find((i) => i.code === "unknown-kind");
    expect(issue).toBeDefined();
    expect(issue?.severity).toBe("warning");
    expect(issue?.spanId).toBe("odd");
    expect(issue?.message).toContain("telepathy");
    // Reporting is not dropping: the span still reaches the viewer.
    expect(spans.map((s) => s.id)).toEqual(["odd"]);
  });

  it("flags a status outside SPAN_STATUSES but keeps the span", () => {
    const { spans, issues } = validateSpans([
      span({ id: "odd", status: "exploded" as never, start: 1 }),
    ]);
    const issue = issues.find((i) => i.code === "unknown-status");
    expect(issue).toBeDefined();
    expect(issue?.severity).toBe("warning");
    expect(issue?.message).toContain("exploded");
    expect(spans.map((s) => s.id)).toEqual(["odd"]);
  });

  it("accepts every kind and status the schema declares", () => {
    const spans = SPAN_KINDS.map((kind, index) =>
      span({ id: `k${index}`, kind, status: SPAN_STATUSES[index % SPAN_STATUSES.length]!, start: index + 1 }),
    );
    const { issues } = validateSpans(spans);
    expect(issues.filter((i) => i.code === "unknown-kind" || i.code === "unknown-status")).toEqual([]);
  });
});

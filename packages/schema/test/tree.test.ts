import { describe, expect, it } from "vitest";
import {
  ancestorsOf,
  buildForest,
  buildGraph,
  buildTimelineRows,
  computeTotals,
  flattenForest,
  readableTrace,
  refreshTrace,
  spanExtent,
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

describe("deep traces", () => {
  // A pi session chains every entry under the previous one (probe on a real
  // 1,142-deep session), so a long agent run is a near-linear span chain. The
  // projections below walked that chain by recursion, one stack frame per hop,
  // which throws `RangeError: Maximum call stack size exceeded` around 6k
  // entries — before the viewer can render anything, in the route that serves
  // the trace. These tests fix the depth, not the machine: nothing here is
  // timing-sensitive.
  const CHAIN = 20_000;

  function chain(depth: number): Span[] {
    const spans: Span[] = [];
    for (let i = 0; i < depth; i += 1) {
      spans.push(span({ id: `s${i}`, parentId: i === 0 ? null : `s${i - 1}`, start: i, end: i + 1 }));
    }
    return spans;
  }

  it("builds a forest from a 20k-deep chain", () => {
    const forest = buildForest(chain(CHAIN));
    expect(forest).toHaveLength(1);
    expect(forest[0]!.span.id).toBe("s0");
    // depth is per node, and the deepest node really is 19,999 hops down.
    const flat = flattenForest(forest);
    expect(flat).toHaveLength(CHAIN);
    expect(flat[0]!.depth).toBe(0);
    expect(flat[CHAIN - 1]!.depth).toBe(CHAIN - 1);
    expect(flat[CHAIN - 1]!.span.id).toBe(`s${CHAIN - 1}`);
  });

  it("flattens a 20k-deep chain in depth-first order", () => {
    const ids = flattenForest(buildForest(chain(CHAIN))).map((n) => n.span.id);
    expect(ids).toHaveLength(CHAIN);
    expect(ids[0]).toBe("s0");
    expect(ids[CHAIN - 1]).toBe(`s${CHAIN - 1}`);
  });

  it("builds timeline rows and a graph from a 20k-deep chain", () => {
    const rows = buildTimelineRows(chain(CHAIN));
    expect(rows).toHaveLength(CHAIN);
    expect(rows[CHAIN - 1]!.depth).toBe(CHAIN - 1);
    const graph = buildGraph(chain(CHAIN));
    expect(graph.nodes).toHaveLength(CHAIN);
    expect(graph.edges).toHaveLength(CHAIN - 1);
  });

  it("detects no cycle in a 20k-deep chain even when it arrives deepest-first", () => {
    // Cycle detection walked parents recursively, and the span order the adapter
    // produces is oldest-first, so the *first* visit is the shallowest and the
    // walk is one hop per call. Reversing the input (a trace exported in any
    // other order) makes every hop a fresh recursive call from the deepest leaf.
    const forward = validateSpans(chain(CHAIN));
    expect(forward.issues.filter((i) => i.code === "cycle-detected")).toEqual([]);
    expect(forward.spans).toHaveLength(CHAIN);
    const reversed = validateSpans([...chain(CHAIN)].reverse());
    expect(reversed.issues.filter((i) => i.code === "cycle-detected")).toEqual([]);
    expect(reversed.spans).toHaveLength(CHAIN);
  });

  it("still finds a real cycle in a deep chain and names it", () => {
    // The rewrite must keep the reported path: a chain whose root points back at
    // its own deepest leaf is a cycle, and the message names the spans involved.
    const spans = chain(CHAIN);
    spans[0] = { ...spans[0]!, parentId: `s${CHAIN - 1}` };
    const { issues } = validateSpans(spans);
    const cycle = issues.find((i) => i.code === "cycle-detected");
    expect(cycle).toBeDefined();
    expect(cycle?.message).toContain("s0");
    expect(cycle?.message).toContain(`s${CHAIN - 1}`);
    expect(cycle?.severity).toBe("error");
  });
});

describe("spanExtent", () => {
  /**
   * The timeline's horizontal axis used to be `Math.min(...starts)` over every
   * span. A spread argument list is bounded by the engine stack, so a trace of
   * ~130k spans threw `RangeError: Maximum call stack size exceeded` before the
   * timeline could draw. The server's 32 MiB body cap admits ~140k spans and the
   * session loader has no cap, so this was reachable through the repo's own
   * ingest, on the default view for large traces.
   */
  const big = (n: number): Span[] =>
    Array.from({ length: n }, (_, i) => span({ id: `s${i}`, start: i, end: i + 1 }));

  it("measures a span list larger than the spread-argument ceiling", () => {
    // 140k is past the ~125-130k where `Math.min(...starts)` throws on this V8,
    // and is the size the audit actually POSTed to a server built from this repo.
    const extent = spanExtent(big(140_000), 0);
    expect(extent).toEqual({ min: 0, max: 140_000 });
  });

  it("does the job the spread it replaced could not finish", () => {
    // The defect itself, encoded: on this engine `Math.min(...starts)` over a
    // 140k-span list throws, which is why the timeline never drew. If a runtime
    // is generous enough to spread it, the demonstration is skipped rather than
    // asserted, so the test states the bug without pinning a V8 stack limit.
    const starts = big(140_000).map((s) => s.start);
    let spreadThrows = false;
    try {
      Math.min(...starts);
    } catch (error) {
      spreadThrows = error instanceof RangeError;
    }
    if (spreadThrows) {
      expect(() => Math.min(...starts)).toThrow(RangeError);
    }
    expect(spanExtent(big(140_000), 0)!.max).toBe(140_000);
  });

  it("agrees with Math.min/Math.max wherever those can still be used", () => {
    const small = [span({ id: "x", start: 5 }), span({ id: "y", start: 2 }), span({ id: "z", start: 9 })];
    const extent = spanExtent(small, 0)!;
    expect(extent.min).toBe(Math.min(...small.map((s) => s.start)));
    expect(extent.max).toBe(Math.max(...small.map((s) => (s.end === null ? 0 : s.end))));
  });

  it("measures an open span to the passed open end, not to its null", () => {
    // A running span has end === null; folding that to 0 would collapse the axis.
    const spans = [span({ id: "a", start: 10, end: null, status: "running" }), span({ id: "b", start: 20, end: 30 })];
    expect(spanExtent(spans, 99)).toEqual({ min: 10, max: 99 });
  });

  it("returns null for no spans, so the caller keeps its own origin", () => {
    expect(spanExtent([], 0)).toBeNull();
  });
});


describe("readableTrace", () => {
  /**
   * The boundary that makes a stored JSON file a `Trace`.
   *
   * `Trace` is an interface, and `POST /api/runs` never enforced it: a captured
   * trace with no `totals` was stored and served as one, the sidebar formatted
   * `run.totals.durationMs` in its first render, and the viewer — which has no
   * error boundary — unmounted entirely. These tests pin the repair at the
   * boundary, field by field, so no consumer has to defend itself.
   */
  const ok = () => ({
    id: "t1",
    name: "run",
    startedAt: 1000,
    endedAt: 4000,
    source: { harness: "pi" },
    spans: [span({ id: "a", start: 1000, end: 4000 })],
    links: [],
    issues: [],
    totals: {
      spanCount: 1,
      llmCalls: 0,
      toolCalls: 1,
      errors: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cost: 0,
      durationMs: 3000,
      busyMs: 3000,
    },
  });

  it("leaves a complete trace alone and reports nothing", () => {
    const raw = ok();
    const { trace, repairs } = readableTrace(raw);
    expect(repairs).toEqual([]);
    expect(trace).toEqual(raw);
  });

  it("fills in totals that were never stored, from the spans", () => {
    // Not zeros: 3000 is the trace's own duration, and a zero here reads as a
    // measurement of a run that took three seconds.
    const raw = ok();
    delete (raw as Record<string, unknown>).totals;
    const { trace, repairs } = readableTrace(raw);
    expect(trace.totals.spanCount).toBe(1);
    expect(trace.totals.toolCalls).toBe(1);
    expect(trace.totals.durationMs).toBe(3000);
    expect(repairs).toEqual([{ field: "totals", problem: "missing" }]);
  });

  it("fills only the holes in partial totals and keeps the numbers it has", () => {
    const raw = ok();
    (raw as Record<string, unknown>).totals = { spanCount: 9, cost: 0.5 };
    const { trace, repairs } = readableTrace(raw);
    expect(trace.totals.spanCount).toBe(9);
    expect(trace.totals.cost).toBe(0.5);
    // Derived, because the file did not say.
    expect(trace.totals.toolCalls).toBe(1);
    expect(trace.totals.durationMs).toBe(3000);
    expect(repairs[0]).toMatchObject({ field: "totals" });
    expect(repairs[0]!.problem).toContain("durationMs");
  });

  it("replaces a null totals with derived ones", () => {
    const raw = ok();
    (raw as Record<string, unknown>).totals = null;
    expect(readableTrace(raw).trace.totals.durationMs).toBe(3000);
  });

  it("defaults a missing source to the unknown harness", () => {
    // `trace.source.harness` is read on the first render of the top bar, so this
    // is the second field that blanked the app.
    const raw = ok();
    delete (raw as Record<string, unknown>).source;
    const { trace, repairs } = readableTrace(raw);
    expect(trace.source.harness).toBe("unknown");
    expect(repairs).toEqual([{ field: "source", problem: "missing" }]);
  });

  it("keeps a harness name it has never heard of, because provenance is not a list", () => {
    // This used to fall back to `unknown`: the union had four members, so the
    // fifth harness's name was thrown away and a repair was recorded. A trace
    // that says which harness wrote it should say so after the round trip.
    const raw = ok();
    raw.source = { harness: "claude-code" } as never;
    const { trace, repairs } = readableTrace(raw);
    expect(trace.source.harness).toBe("claude-code");
    expect(repairs).toEqual([]);
  });

  it("keeps the rest of the source when it replaces an unusable harness name", () => {
    const raw = ok();
    raw.source = { harness: "two words" as never, file: "/tmp/session.jsonl" };
    const { trace, repairs } = readableTrace(raw);
    expect(trace.source.harness).toBe("unknown");
    expect(trace.source.file).toBe("/tmp/session.jsonl");
    expect(repairs[0]!.field).toBe("source");
  });

  it("accepts no harness name that a stored file could not sensibly carry", () => {
    // The name is printed in every sidebar row, so the shape rules matter: a
    // control character, an unbounded string or surrounding space is not a
    // harness, and each falls back instead of rendering.
    for (const bad of ["", " padded", "tab\there", "x".repeat(65), "nul\u0000byte"]) {
      const raw = ok();
      raw.source = { harness: bad } as never;
      expect(readableTrace(raw).trace.source.harness, JSON.stringify(bad)).toBe("unknown");
    }
    for (const good of ["pi", "arena", "otel", "claude-code", "cursor", "gemini-cli", "a.b:c-d"]) {
      const raw = ok();
      raw.source = { harness: good } as never;
      expect(readableTrace(raw).trace.source.harness, good).toBe(good);
    }
  });

  it("defaults the collections and the labels instead of leaving them undefined", () => {
    const raw: Record<string, unknown> = { spans: [] };
    const { trace, repairs } = readableTrace(raw);
    expect(trace.links).toEqual([]);
    expect(trace.issues).toEqual([]);
    expect(trace.name.length).toBeGreaterThan(0);
    expect(trace.id.length).toBeGreaterThan(0);
    expect(repairs.map((r) => r.field).sort()).toEqual(["endedAt", "id", "issues", "links", "name", "source", "startedAt", "totals"]);
  });

  it("recovers the time window from the spans when the trace lost it", () => {
    const raw = ok();
    delete (raw as Record<string, unknown>).startedAt;
    delete (raw as Record<string, unknown>).endedAt;
    const { trace } = readableTrace(raw);
    expect(trace.startedAt).toBe(1000);
    expect(trace.endedAt).toBe(4000);
  });

  it("merges issues rather than overwriting them", () => {
    const raw = ok();
    const { trace } = readableTrace({ ...raw, issues: [{ code: "orphan-span", severity: "warning", message: "x" }] });
    expect(trace.issues).toHaveLength(1);
  });

  it("survives the three shapes a broken file takes: null, array, string", () => {
    for (const raw of [null, [], "not a trace", 42]) {
      const { trace, repairs } = readableTrace(raw);
      expect(trace.spans).toEqual([]);
      expect(trace.totals.spanCount).toBe(0);
      expect(repairs.length).toBeGreaterThan(0);
    }
  });

  it("does not spread span starts, so a 140k-span trace is not a crash here", () => {
    // The boundary must not reintroduce the RangeError that iteration 18 removed
    // from the timeline: this function runs on the very same traces.
    const spans = Array.from({ length: 140_000 }, (_, i) => span({ id: `s${i}`, start: i, end: i + 1 }));
    const { trace } = readableTrace({ spans });
    expect(trace.startedAt).toBe(0);
    expect(trace.endedAt).toBe(140_000);
  });
});

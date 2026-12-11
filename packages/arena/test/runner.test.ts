import { describe, expect, it } from "vitest";
import { defaultResearchSpec, type SpecNode } from "@agentarena/schema";
import { runSpec, type Drivers, type SearchResult } from "../src/runner.js";
import { memorySink } from "../src/spans.js";
import { renderTemplate } from "../src/template.js";

const FOUND: SearchResult[] = [
  { title: "A", url: "https://a.test/1", snippet: "alpha" },
  { title: "B", url: "https://b.test/2", snippet: "beta" },
];

/** Records every prompt it was given, so tests can assert on wiring. */
function fakeDrivers(overrides: Partial<Drivers> = {}): Drivers & { prompts: string[]; searches: string[] } {
  const prompts: string[] = [];
  const searches: string[] = [];
  return {
    prompts,
    searches,
    model: {
      id: "fake-model",
      async complete({ prompt }) {
        prompts.push(prompt);
        if (prompt.includes("search queries")) {
          return { text: "first query\nsecond query", model: "fake-model" };
        }
        if (prompt.includes("Extract")) return { text: "found: alpha and beta", model: "fake-model" };
        return { text: "final answer", model: "fake-model" };
      },
    },
    search: {
      id: "fake-search",
      async search({ query }) {
        searches.push(query);
        return FOUND;
      },
    },
    ...overrides,
  };
}

describe("runSpec", () => {
  it("runs the default research loop and returns the answer", async () => {
    const drivers = fakeDrivers();
    const sink = memorySink();
    const result = await runSpec({
      spec: defaultResearchSpec(0),
      goal: "what is dagre",
      drivers,
      sink,
      traceId: "t-run",
    });

    expect(result.answer).toBe("final answer");
    // maxRounds 2 means the loop body runs twice.
    expect(result.rounds).toBe(2);
    expect(result.errors).toEqual([]);
  });

  it("searches once per planned query, per round", async () => {
    const drivers = fakeDrivers();
    await runSpec({
      spec: defaultResearchSpec(0),
      goal: "g",
      drivers,
      sink: memorySink(),
      traceId: "t",
    });
    // 2 queries planned x 2 rounds.
    expect(drivers.searches).toEqual(["first query", "second query", "first query", "second query"]);
  });

  it("emits a span tree with the loop nesting its own work", async () => {
    const sink = memorySink();
    await runSpec({
      spec: defaultResearchSpec(0),
      goal: "g",
      drivers: fakeDrivers(),
      sink,
      traceId: "t-nest",
    });

    const byId = new Map(sink.spans.map((s) => [s.id, s]));
    const root = sink.spans.find((s) => s.parentId === null);
    expect(root?.kind).toBe("agent");

    const loops = sink.spans.filter((s) => s.kind === "loop");
    expect(loops).toHaveLength(1);
    expect(loops[0]?.parentId).toBe(root?.id ?? null);

    // Per-query spans nest under their node's span, and that chain must reach
    // the loop rather than skipping up to the root.
    const retrievals = sink.spans.filter((s) => s.kind === "retrieval");
    expect(retrievals.length).toBeGreaterThan(0);
    for (const span of retrievals) {
      let current = byId.get(span.parentId ?? "");
      const chain: string[] = [];
      while (current) {
        chain.push(current.kind);
        current = current.parentId ? byId.get(current.parentId) : undefined;
      }
      expect(chain).toContain("loop");
    }
  });

  it("never runs a loop-body node outside the loop", async () => {
    // Regression guard: the first implementation walked executionOrder and ran
    // loop-body nodes at top level AND inside the loop, doubling every loop's
    // work. Counting node spans is the cheapest way to catch it.
    const sink = memorySink();
    const result = await runSpec({
      spec: defaultResearchSpec(0),
      goal: "g",
      drivers: fakeDrivers(),
      sink,
      traceId: "t-once",
    });
    // plan runs once; search + analyse run once per round (2 rounds).
    const byNode = new Map<string, number>();
    for (const span of sink.spans) {
      const nodeId = span.attributes?.arenaNodeId;
      if (typeof nodeId !== "string") continue;
      if (span.kind === "retrieval" && span.name.startsWith("search: ")) continue; // per-query child
      byNode.set(nodeId, (byNode.get(nodeId) ?? 0) + 1);
    }
    expect(byNode.get("plan-1")).toBe(1);
    expect(byNode.get("output-1")).toBe(1);
    expect(byNode.get("search-1")).toBe(2);
    expect(byNode.get("analyse-1")).toBe(2);
    // input + plan + (search + analyse) x 2 rounds + output
    expect(result.nodesRun).toBe(1 + 1 + 2 * 2 + 1);
  });

  it("attributes every span to the spec node that produced it", async () => {
    const sink = memorySink();
    await runSpec({
      spec: defaultResearchSpec(0),
      goal: "g",
      drivers: fakeDrivers(),
      sink,
      traceId: "t-attr",
    });
    const nodeIds = new Set(
      sink.spans.map((s) => s.attributes?.arenaNodeId).filter((id): id is string => typeof id === "string"),
    );
    // Every spec node except the loop marker appears on a span, and the loop
    // marker appears on its own span.
    expect(nodeIds).toContain("plan-1");
    expect(nodeIds).toContain("search-1");
    expect(nodeIds).toContain("analyse-1");
    expect(nodeIds).toContain("output-1");
    expect(nodeIds).toContain("loop-1");
  });

  it("closes every span so no work is left mid-flight", async () => {
    const sink = memorySink();
    await runSpec({
      spec: defaultResearchSpec(0),
      goal: "g",
      drivers: fakeDrivers(),
      sink,
      traceId: "t-closed",
    });
    for (const span of sink.spans) {
      expect(span.end, `${span.id} left open`).not.toBeNull();
      expect(span.status).not.toBe("running");
      expect(span.end!).toBeGreaterThanOrEqual(span.start);
    }
  });

  it("records a failed query without destroying the run", async () => {    const drivers = fakeDrivers({
      search: {
        id: "flaky",
        async search({ query }) {
          if (query === "first query") throw new Error("rate limited");
          return FOUND;
        },
      },
    });
    const sink = memorySink();
    const result = await runSpec({
      spec: defaultResearchSpec(0),
      goal: "g",
      drivers,
      sink,
      traceId: "t-flaky",
    });

    expect(result.answer).toBe("final answer");
    expect(result.errors).toContain("rate limited");
    // One failed query span per round, plus the root span reporting that the
    // run had errors -- a run whose child failed must not look clean.
    const failedQueries = sink.spans.filter((s) => s.status === "error" && s.kind === "retrieval");
    expect(failedQueries).toHaveLength(2);
    expect(failedQueries[0]?.attributes?.error).toBe("rate limited");
    const root = sink.spans.find((s) => s.parentId === null);
    expect(root?.status).toBe("error");
  });

  it("refuses to run a spec whose loop has no rounds", async () => {
    const spec = defaultResearchSpec(0);
    const broken = {
      ...spec,
      nodes: spec.nodes.map((n) => (n.kind === "loop" ? { ...n, maxRounds: 0 } : n)),
    };
    await expect(
      runSpec({ spec: broken, goal: "g", drivers: fakeDrivers(), sink: memorySink(), traceId: "t" }),
    ).rejects.toThrow(/cannot run.*maxRounds/s);
  });

  it("honours an abort instead of running every round", async () => {
    const controller = new AbortController();
    const drivers = fakeDrivers({
      search: {
        id: "aborting",
        async search() {
          controller.abort(new Error("user stopped it"));
          return FOUND;
        },
      },
    });
    const sink = memorySink();
    await expect(
      runSpec({
        spec: defaultResearchSpec(0),
        goal: "g",
        drivers,
        sink,
        traceId: "t-abort",
        signal: controller.signal,
      }),
    ).rejects.toThrow("user stopped it");
    expect(sink.spans.filter((s) => s.kind === "loop")).toHaveLength(1);
    expect(sink.spans.some((s) => s.status === "running")).toBe(false);
  });
});

describe("renderTemplate", () => {
  it("substitutes known variables", () => {
    expect(renderTemplate("Q: {{goal}}", { goal: "why" })).toBe("Q: why");
  });

  it("leaves unknown variables visible instead of blanking them", () => {
    // A typo should be visible in the prompt, not silently empty context.
    expect(renderTemplate("{{goal}} {{typo}}", { goal: "why" })).toBe("why {{typo}}");
  });

  it("tolerates whitespace inside the braces", () => {
    expect(renderTemplate("{{ goal }}", { goal: "x" })).toBe("x");
  });

  it("does not re-expand substituted values", () => {
    // A model output containing {{goal}} must not be re-rendered.
    expect(renderTemplate("{{input}}", { input: "{{goal}}", goal: "g" })).toBe("{{goal}}");
  });
});

describe("SpecNode kinds", () => {
  it("maps each kind to a span kind the viewer understands", async () => {
    const sink = memorySink();
    await runSpec({
      spec: defaultResearchSpec(0),
      goal: "g",
      drivers: fakeDrivers(),
      sink,
      traceId: "t-kinds",
    });
    const kinds = new Set(sink.spans.map((s) => s.kind));
    for (const kind of kinds) {
      expect(["agent", "llm", "tool", "retrieval", "loop", "message", "node", "thinking", "error"]).toContain(
        kind as string,
      );
    }
  });
});

describe("fetch node robustness", () => {
  /** Swap the analyse node for a fetch node: fetch consumes the search results. */
  function fetchSpec() {
    const spec = defaultResearchSpec(0);
    return {
      ...spec,
      nodes: spec.nodes.map((node) => (node.kind === "analyse" ? { ...node, kind: "fetch" as const } : node)),
    };
  }

  it("survives a result whose url does not parse", async () => {
    // Regression guard: the span name used to be built by `new URL(result.url)`
    // OUTSIDE the per-page try, so one malformed url from a search driver threw
    // past the catch and killed the whole fetch node: every page after it was
    // never attempted and the run reported a dead node. Now the bad url costs
    // exactly that one page and its well-formed neighbours still fetch.
    const fetched: string[] = [];
    const drivers = fakeDrivers({
      search: {
        id: "bad-urls",
        async search() {
          return [
            { title: "broken", url: "not a url", snippet: "no scheme" },
            { title: "good", url: "https://good.test/page", snippet: "fine" },
          ];
        },
      },
      fetch: {
        id: "strict",
        async fetch({ url }) {
          fetched.push(url);
          if (!URL.canParse(url)) throw new Error(`Invalid URL: ${url}`);
          return { title: url, text: "page body" };
        },
      },
    });
    const sink = memorySink();
    const result = await runSpec({ spec: fetchSpec(), goal: "g", drivers, sink, traceId: "t-bad-url" });

    // The malformed url was attempted, so its failure is a page span of its own.
    expect(fetched).toContain("not a url");
    // Its well-formed neighbour is fetched on every attempt, not zero times.
    expect(fetched.filter((url) => url === "https://good.test/page").length).toBeGreaterThan(0);

    const pages = sink.spans.filter((s) => s.kind === "retrieval" && s.name.startsWith("fetch: "));
    // One page span per attempt: nothing is skipped after the failure.
    expect(pages).toHaveLength(fetched.length);
    const broken = pages.filter((s) => s.status === "error");
    expect(broken.length).toBeGreaterThan(0);
    expect(broken.every((s) => s.name === "fetch: not a url")).toBe(true);
    expect(broken[0]?.attributes?.url).toBe("not a url");
    // The bad pages are counted against the run, not swallowed.
    expect(result.errors.filter((message) => message.startsWith("Invalid URL: not a url")).length).toBe(
      broken.length,
    );

    // The fetch node itself completes, and the answer is still produced.
    expect(pages.filter((s) => s.status === "ok").length).toBeGreaterThan(0);
    const fetchNodeSpan = sink.spans.find((s) => s.attributes?.arenaNodeId === "analyse-1");
    expect(fetchNodeSpan?.status).toBe("ok");
    expect(result.answer).toBe("final answer");
  });

  it("runs fetch nodes at all", async () => {
    // Guard against the other direction: a fetch node that silently does nothing.
    const sink = memorySink();
    await runSpec({
      spec: fetchSpec(),
      goal: "g",
      drivers: fakeDrivers({
        fetch: {
          id: "cache",
          async fetch({ url }) {
            return { title: url, text: "body" };
          },
        },
      }),
      sink,
      traceId: "t-fetch",
    });
    const pages = sink.spans.filter((s) => s.kind === "retrieval" && s.name.startsWith("fetch: "));
    expect(pages.length).toBeGreaterThan(0);
    expect(pages.every((s) => s.status === "ok")).toBe(true);
    expect(pages[0]?.attributes?.chars).toBe(4);
  });
});

describe("a graph whose nodes form a next-edge cycle", () => {
  // Before: `executionOrder` returned a *partial* order (Kahn's algorithm emits
  // nothing for a node on a cycle), so the runner ran the nodes it could, never
  // looked at the two on the cycle, and returned a normal result with
  // `errors: []` — a run that silently did less than the graph said. A graph
  // editor makes this one drag away: dropping the direction of the feedback edge
  // that closes a research loop produces exactly this spec.
  const cyclicSpec = () => ({
    id: "cyclic",
    name: "cyclic graph",
    createdAt: 0,
    updatedAt: 0,
    nodes: [
      { id: "in", kind: "input", title: "in" },
      { id: "a", kind: "search", title: "a", config: { limit: 1 } },
      { id: "b", kind: "analyse", title: "b", prompt: "extract {{results}}" },
      { id: "out", kind: "output", title: "out", prompt: "answer {{findings}}" },
    ] as SpecNode[],
    edges: [
      { id: "e1", source: "in", target: "a" },
      { id: "e2", source: "a", target: "b" },
      { id: "e3", source: "b", target: "a" },
      { id: "e4", source: "in", target: "out" },
    ],
  });

  it("refuses to run instead of quietly skipping the nodes on the cycle", async () => {
    const sink = memorySink();
    await expect(
      runSpec({ spec: cyclicSpec(), goal: "g", drivers: fakeDrivers(), sink, traceId: "t-cyclic" }),
    ).rejects.toThrow(/Cycle among next edges: a → b → a/);
    // A refusal must not leave a half-run behind: nothing is emitted at all.
    expect(sink.spans).toEqual([]);
  });

  it("still runs the same graph once the closing edge is marked feedback", async () => {
    const spec = cyclicSpec();
    const asLoop = { ...spec, edges: spec.edges.map((e) => (e.id === "e3" ? { ...e, kind: "feedback" as const } : e)) };
    const sink = memorySink();
    const result = await runSpec({ spec: asLoop, goal: "g", drivers: fakeDrivers(), sink, traceId: "t-loop" });
    expect(result.errors).toEqual([]);
    const ran = sink.spans.filter((s) => s.attributes?.arenaNodeId).map((s) => s.attributes?.arenaNodeId);
    expect(ran).toContain("a");
    expect(ran).toContain("b");
  });
});

describe("nested loops", () => {
  // `loopBody` is documented as "everything downstream of it that is not the
  // output", and the runner claims a body node runs once per round of the loop
  // that owns it. With a loop inside a loop both claims could not hold: every
  // node below either loop was claimed by the outer one, the inner loop was
  // treated as an ordinary body node, and its own rounds were never run. A graph
  // saying 2 x 3 = 6 passes over `s` executed two.
  function nestedSpec(): { spec: ReturnType<typeof defaultResearchSpec>; searches: { n: number } } {
    const base = defaultResearchSpec(0);
    const nodes: SpecNode[] = [
      { id: "in", kind: "input", title: "in" },
      { id: "outer", kind: "loop", title: "outer", maxRounds: 2 },
      { id: "inner", kind: "loop", title: "inner", maxRounds: 3 },
      { id: "s", kind: "search", title: "s", config: { limit: 1 } },
      { id: "out", kind: "output", title: "out", prompt: "answer {{findings}}" },
    ];
    const edges = [
      { id: "e1", source: "in", target: "outer" },
      { id: "e2", source: "outer", target: "inner" },
      { id: "e3", source: "inner", target: "s" },
      { id: "e4", source: "s", target: "inner", kind: "feedback" as const },
      { id: "e5", source: "outer", target: "out" },
    ];
    return { spec: { ...base, id: "nested", name: "nested", nodes, edges }, searches: { n: 0 } };
  }

  it("runs an inner loop's rounds once per outer round", async () => {
    const { spec, searches } = nestedSpec();
    const sink = memorySink();
    const result = await runSpec({
      spec,
      goal: "g",
      drivers: fakeDrivers({
        search: {
          id: "counting",
          async search() {
            searches.n += 1;
            return FOUND;
          },
        },
      }),
      sink,
      traceId: "t-nested",
    });
    // 2 outer rounds x 3 inner rounds x 1 search node. `nodesRun` also counts
    // the input and output nodes, which run once each.
    expect(searches.n).toBe(6);
    expect(result.errors).toEqual([]);
    expect(result.nodesRun).toBe(8);
  });

  it("nests the inner loop's spans inside the outer loop's round spans", async () => {
    const { spec } = nestedSpec();
    const sink = memorySink();
    await runSpec({ spec, goal: "g", drivers: fakeDrivers(), sink, traceId: "t-nested-tree" });
    const byId = new Map(sink.spans.map((s) => [s.id, s]));
    const loops = sink.spans.filter((s) => s.kind === "loop");
    // The outer loop's span appears once; the inner loop's appears once per
    // outer round, which is the whole point of nesting.
    expect(loops.filter((s) => s.name === "outer")).toHaveLength(1);
    expect(loops.filter((s) => s.name === "inner")).toHaveLength(2);
    const outer = loops.find((s) => s.name === "outer");
    expect(outer?.attributes?.roundsCompleted).toBe(2);
    for (const inner of loops.filter((s) => s.name === "inner")) {
      expect(inner.attributes?.roundsCompleted).toBe(3);
      // Its highest ancestor below the root must be an outer round span: that is
      // the difference between a nested loop and one that ran as a body node.
      const chain: string[] = [];
      let cursor = inner.parentId;
      while (cursor) {
        chain.push(cursor);
        cursor = byId.get(cursor)?.parentId ?? null;
      }
      const outerRound = chain.map((id) => byId.get(id)).find((s) => s?.name.startsWith("round ") && s.parentId === outer?.id);
      expect(outerRound).toBeDefined();
    }
    // Round spans: 2 for the outer loop, 3 under each of its two inner loops.
    expect(sink.spans.filter((s) => s.name.startsWith("round "))).toHaveLength(2 + 6);
  });

  it("refuses to run a graph that declares more passes than the cap", async () => {
    const { spec } = nestedSpec();
    const tooBig = {
      ...spec,
      nodes: spec.nodes.map((n) => (n.id === "inner" ? { ...n, maxRounds: 40 } : n)),
    };
    await expect(
      runSpec({ spec: tooBig, goal: "g", drivers: fakeDrivers(), sink: memorySink(), traceId: "t-cap" }),
    ).rejects.toThrow(/-pass limit for one run/);
  });
});

describe("what a node's limit actually collects", () => {
  /**
   * A fetch node's `config.limit` is typed by a human into a plain field, and the
   * runner used to read it with `Number(...)` straight into `results.slice`:
   *
   *     limit 3    -> 3 pages
   *     limit -1   -> slice(0, -1) drops the LAST result, so 4 of 5
   *     limit "abc"-> slice(0, NaN) reads none
   *
   * and every one of those runs reported `errors: []`, so a mistyped box changed
   * the run with nothing to show for it. These tests execute the run and count
   * the fetch spans that were actually recorded, which is the evidence the log
   * quotes.
   */
  function fetchSpec(limit: unknown) {
    const nodes = [
      { id: "in", kind: "input", title: "Input" },
      { id: "plan", kind: "plan", title: "Plan" },
      { id: "search", kind: "search", title: "Search", config: { limit: 5 } },
      { id: "fetch", kind: "fetch", title: "Fetch", config: { limit } },
      { id: "out", kind: "output", title: "Output" },
    ] as SpecNode[];
    const edges = [
      { id: "e1", source: "in", target: "plan", kind: "next" as const },
      { id: "e2", source: "plan", target: "search", kind: "next" as const },
      { id: "e3", source: "search", target: "fetch", kind: "next" as const },
      { id: "e4", source: "fetch", target: "out", kind: "next" as const },
    ];
    return function (): Parameters<typeof runSpec>[0]["spec"] {
      return { id: "g", name: "limit", nodes, edges, createdAt: 0, updatedAt: 0 };
    }();
  }

  /** A driver set whose search returns five results and whose fetch counts calls. */
  function countingDrivers(): Drivers & { fetched: string[] } {
    const fetched: string[] = [];
    const found = Array.from({ length: 5 }, (_, i) => ({
      title: `r${i}`,
      url: `https://example.test/${i}`,
      snippet: "s",
    }));
    return {
      fetched,
      model: {
        id: "m",
        async complete() {
          return { text: "q1" };
        },
      },
      search: {
        id: "s",
        async search() {
          return found;
        },
      },
      fetch: {
        id: "f",
        async fetch({ url }) {
          fetched.push(url);
          return { url, title: url, text: "page" };
        },
      },
    };
  }

  it("reads exactly the number of pages the node declares", async () => {
    const drivers = countingDrivers();
    await runSpec({ spec: fetchSpec(3), goal: "g", drivers, sink: memorySink(), traceId: "t" });
    expect(drivers.fetched).toHaveLength(3);
  });

  it("floors a fractional limit instead of slicing at a fraction", async () => {
    // slice(0, 1.5) keeps 2 entries (the end index is truncated by slice itself,
    // but 2.9 truncates to 2 only because of ToIntegerOrInfinity); saying "1" and
    // reading 1 is the honest reading of a field labelled "limit".
    const drivers = countingDrivers();
    await runSpec({ spec: fetchSpec(1.9), goal: "g", drivers, sink: memorySink(), traceId: "t" });
    expect(drivers.fetched).toHaveLength(1);
  });

  it("falls back to the default when the limit is left empty", async () => {
    // An empty box means "not filled in" and keeps the node default (3), rather
    // than meaning "collect nothing".
    const drivers = countingDrivers();
    await runSpec({ spec: fetchSpec(""), goal: "g", drivers, sink: memorySink(), traceId: "t" });
    expect(drivers.fetched).toHaveLength(3);
  });

  it("refuses to run a graph whose limit no run could honour", async () => {
    // The runner refuses rather than coercing: a validation error is the signal a
    // composer shows, and `errors: []` was what made this defect invisible.
    await expect(
      runSpec({ spec: fetchSpec(-1), goal: "g", drivers: countingDrivers(), sink: memorySink(), traceId: "t" }),
    ).rejects.toThrow(/not a whole number of items/);
    await expect(
      runSpec({ spec: fetchSpec("abc"), goal: "g", drivers: countingDrivers(), sink: memorySink(), traceId: "t" }),
    ).rejects.toThrow(/not a whole number of items/);
  });
});


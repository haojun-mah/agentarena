import { describe, expect, it } from "vitest";
import {
  buildTurnRows,
  groupByTurn,
  maxChainDepth,
  turnTotals,
  type TurnRow,
} from "../src/turns.js";
import type { Span, Trace } from "../src/types.js";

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

function user(id: string, start: number, text: string): Span {
  return span({
    id,
    start,
    end: start,
    kind: "message",
    name: "user",
    attributes: { role: "user" },
    content: [{ type: "text", text }],
  });
}

function llm(id: string, parentId: string, start: number, end: number, model = "m1"): Span {
  return span({ id, parentId, start, end, kind: "llm", name: model, model });
}

/** user → llm → two parallel tools, then a second llm → one tool. */
const conversation: Span[] = [
  span({ id: "root", start: 1000, end: 9000, kind: "agent" }),
  user("u1", 1000, "do the thing"),
  llm("l1", "u1", 1100, 3000),
  span({ id: "t1", parentId: "l1", start: 3100, end: 3400, kind: "tool", name: "bash" }),
  span({ id: "t2", parentId: "l1", start: 3100, end: 3300, kind: "tool", name: "read" }),
  llm("l2", "t1", 3500, 5000),
  span({ id: "t3", parentId: "l2", start: 5100, end: 5200, kind: "tool", name: "bash" }),
  user("u2", 6000, "second prompt"),
  llm("l3", "u2", 6100, 7000),
];

function rowsOf(spans: readonly Span[]): TurnRow[] {
  return buildTurnRows(spans);
}

describe("buildTurnRows", () => {
  it("starts a turn per user message and a step per llm call", () => {
    const rows = rowsOf(conversation);
    expect(rows.filter((r) => r.kind === "turn").map((r) => r.turn)).toEqual([1, 2]);
    expect(rows.filter((r) => r.kind === "step").map((r) => `${r.turn}.${r.step}`)).toEqual([
      "1.1",
      "1.2",
      "2.1",
    ]);
  });

  it("keeps depth at 2 or less no matter how long the chain is", () => {
    const rows = rowsOf(conversation);
    expect(Math.max(...rows.map((r) => r.depth))).toBe(2);
  });

  it("marks tool calls that ran in parallel with a sibling", () => {
    const rows = rowsOf(conversation);
    const t1 = rows.find((r) => r.id === "t1")!;
    const t2 = rows.find((r) => r.id === "t2")!;
    const t3 = rows.find((r) => r.id === "t3")!;
    expect(t1.parallel).toBe(true);
    expect(t2.parallel).toBe(true);
    expect(t3.parallel).toBe(false);
  });

  it("nests tools under the step that issued them, not under the turn", () => {
    const rows = rowsOf(conversation);
    const t1 = rows.find((r) => r.id === "t1")!;
    expect(t1.kind).toBe("tool");
    expect(t1.depth).toBe(2);
    expect(t1.step).toBe(1);
    expect(t1.turn).toBe(1);
  });

  it("labels a turn with its first line of prompt text", () => {
    const rows = rowsOf(conversation);
    expect(rows[0]!.label).toBe("do the thing");
  });

  it("labels a step with the model that produced it", () => {
    const rows = rowsOf(conversation);
    expect(rows.find((r) => r.id === "l1")!.label).toBe("m1");
  });

  it("counts rows hidden under each turn header", () => {
    const rows = rowsOf(conversation);
    const turn1 = rows.find((r) => r.kind === "turn" && r.turn === 1)!;
    // l1, t1, t2, l2, t3
    expect(turn1.children).toBe(5);
  });

  it("uses span duration, never a gap between timestamps", () => {
    const rows = rowsOf(conversation);
    expect(rows.find((r) => r.id === "l1")!.durationMs).toBe(1900);
    expect(rows.find((r) => r.id === "t1")!.durationMs).toBe(300);
  });

  it("survives a tool whose step never appeared", () => {
    const rows = rowsOf([user("u1", 1000, "hi"), span({ id: "orphan", start: 2000, end: 2100, kind: "tool" })]);
    expect(rows.some((r) => r.id === "orphan")).toBe(true);
    expect(rows.find((r) => r.id === "orphan")!.turn).toBe(1);
  });

  it("returns nothing for an empty trace", () => {
    expect(rowsOf([])).toEqual([]);
  });

  it("does not loop forever on a parent cycle", () => {
    const cyclic: Span[] = [
      span({ id: "a", parentId: "b", start: 1, end: 2, kind: "tool" }),
      span({ id: "b", parentId: "a", start: 2, end: 3, kind: "tool" }),
    ];
    expect(() => rowsOf(cyclic)).not.toThrow();
  });

  it("marks error steps and tools as not ok", () => {
    const rows = rowsOf([
      user("u1", 1000, "x"),
      llm("l1", "u1", 1100, 2000),
      span({ id: "t1", parentId: "l1", start: 2100, end: 2200, kind: "tool", status: "error" }),
    ]);
    expect(rows.find((r) => r.id === "t1")!.ok).toBe(false);
  });
});

describe("turnTotals", () => {
  it("counts turns, steps, tools and errors", () => {
    const totals = turnTotals(rowsOf(conversation));
    expect(totals.turns).toBe(2);
    expect(totals.steps).toBe(3);
    expect(totals.tools).toBe(3);
    expect(totals.errors).toBe(0);
  });

  it("counts parallel tools separately from sequential ones", () => {
    expect(turnTotals(rowsOf(conversation)).parallelTools).toBe(2);
  });

  it("sums step time from durations", () => {
    // l1 1900 + l2 1500 + l3 900
    expect(turnTotals(rowsOf(conversation)).stepMs).toBe(4300);
  });
});

describe("groupByTurn", () => {
  it("returns one group per turn header, steps under it", () => {
    const groups = groupByTurn(rowsOf(conversation));
    expect(groups).toHaveLength(2);
    expect(groups[0]!.rows.map((r) => r.id)).toEqual(["l1", "t1", "t2", "l2", "t3"]);
    expect(groups[1]!.rows.map((r) => r.id)).toEqual(["l3"]);
  });
});

describe("maxChainDepth", () => {
  it("reports the longest parent chain, which is what the tree indents", () => {
    const trace = { spans: conversation } as Trace;
    expect(maxChainDepth(trace)).toBe(4); // root → u1 → l1 → t1 → l2
  });

  it("is zero for a flat trace", () => {
    expect(maxChainDepth({ spans: [span({ id: "a", start: 1 })] } as Trace)).toBe(0);
  });
});

/** An Arena run: agent root → input message (no role) → llm → retrieval. */
const arenaTrace: Span[] = [
  span({ id: "agent-1", start: 1000, end: 9000, kind: "agent", name: "research loop" }),
  span({
    id: "message-2",
    parentId: "agent-1",
    start: 1010,
    end: 1010,
    kind: "message",
    name: "Question",
  }),
  span({ id: "llm-3", parentId: "agent-1", start: 1100, end: 2100, kind: "llm", name: "Plan queries" }),
  span({
    id: "retrieval-4",
    parentId: "agent-1",
    start: 2200,
    end: 2600,
    kind: "retrieval",
    name: "search: rust tracing",
  }),
  span({ id: "llm-5", parentId: "agent-1", start: 2700, end: 3900, kind: "llm", name: "Write answer" }),
];

describe("arena traces (message spans carry no role)", () => {
  it("opens a turn from the input message so the projection is not empty", () => {
    const rows = buildTurnRows(arenaTrace);
    expect(rows.filter((r) => r.kind === "turn").map((r) => r.turn)).toEqual([1]);
    const groups = groupByTurn(rows);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.rows.filter((r) => r.kind === "step")).toHaveLength(2);
    expect(turnTotals(rows).turns).toBe(1);
    expect(turnTotals(rows).steps).toBe(2);
  });
});

describe("groupByTurn without any turn header", () => {
  it("hangs orphan rows under a synthetic turn 0 instead of dropping them", () => {
    const rows = buildTurnRows([
      span({ id: "llm-a", start: 10, end: 20, kind: "llm", name: "m" }),
      span({ id: "tool-b", start: 20, end: 30, kind: "tool", name: "bash" }),
    ]);
    expect(rows.filter((r) => r.kind === "turn")).toHaveLength(0);
    const groups = groupByTurn(rows);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.turn.turn).toBe(0);
    expect(groups[0]!.rows.map((r) => r.id)).toEqual(["llm-a", "tool-b"]);
    expect(groups[0]!.turn.children).toBe(2);
  });
});

describe("maxChainDepth on long chains", () => {
  it("matches the naive walk on a 2,000-deep chain and stays linear", () => {
    const deep: Span[] = [];
    for (let i = 0; i < 2000; i++) {
      deep.push(span({ id: `s${i}`, parentId: i === 0 ? null : `s${i - 1}`, start: i, end: i + 1 }));
    }
    const started = performance.now();
    expect(maxChainDepth({ spans: deep } as Trace)).toBe(1999);
    expect(performance.now() - started).toBeLessThan(150);
  });

  it("does not loop forever on a cycle", () => {
    const a = span({ id: "a", parentId: "b", start: 1, end: 2 });
    const b = span({ id: "b", parentId: "a", start: 1, end: 2 });
    expect(maxChainDepth({ spans: [a, b] } as Trace)).toBeLessThanOrEqual(2);
  });

  it("counts a span whose parent is missing one level deep", () => {
    expect(maxChainDepth({ spans: [span({ id: "x", parentId: "ghost", start: 1, end: 2 })] } as Trace)).toBe(1);
  });
});

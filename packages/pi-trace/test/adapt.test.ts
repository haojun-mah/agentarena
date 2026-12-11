import { describe, expect, it } from "vitest";
import { adaptSession, parseSessionText } from "../src/index.js";
import { buildForest, flattenForest } from "@agentarena/schema";

const header = {
  type: "session",
  version: 3,
  id: "sess-1",
  timestamp: "2026-01-01T00:00:00.000Z",
  cwd: "/home/user/code/demo",
};

const entries = [
  {
    type: "model_change",
    id: "e0",
    parentId: null,
    timestamp: "2026-01-01T00:00:01.000Z",
    provider: "anthropic",
    modelId: "claude-sonnet-4-5",
  },
  {
    type: "message",
    id: "e1",
    parentId: "e0",
    timestamp: "2026-01-01T00:00:02.000Z",
    message: { role: "user", content: "Find the failing test", timestamp: 1767225602000 },
  },
  {
    type: "message",
    id: "e2",
    parentId: "e1",
    timestamp: "2026-01-01T00:00:05.000Z",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", text: "Let me look at the tests." },
        { type: "text", text: "Running the suite." },
        { type: "toolCall", id: "call_1", name: "bash", arguments: { command: "pnpm test" } },
      ],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      stopReason: "toolUse",
      usage: { input: 1200, output: 80, totalTokens: 1280, cost: { total: 0.02 } },
      timestamp: 1767225605000,
    },
  },
  {
    type: "message",
    id: "e3",
    parentId: "e2",
    timestamp: "2026-01-01T00:00:12.000Z",
    message: {
      role: "toolResult",
      toolCallId: "call_1",
      toolName: "bash",
      content: [{ type: "text", text: "1 test failed" }],
      isError: false,
      timestamp: 1767225612000,
    },
  },
  {
    type: "message",
    id: "e4",
    parentId: "e3",
    timestamp: "2026-01-01T00:00:20.000Z",
    message: {
      role: "assistant",
      content: [{ type: "toolCall", id: "call_2", name: "read", arguments: { path: "src/a.test.ts" } }],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      stopReason: "toolUse",
      usage: { input: 1400, output: 40, totalTokens: 1440 },
      timestamp: 1767225620000,
    },
  },
  {
    type: "message",
    id: "e5",
    parentId: "e4",
    timestamp: "2026-01-01T00:00:24.000Z",
    message: {
      role: "toolResult",
      toolCallId: "call_2",
      toolName: "read",
      content: [{ type: "text", text: "ENOENT: no such file" }],
      isError: true,
      nestedCalls: {
        calls: [{ id: "n1", name: "glob", status: "ok", durationMs: 30 }],
        complete: true,
      },
      timestamp: 1767225624000,
    },
  },
];

const jsonl = [header, ...entries].map((e) => JSON.stringify(e)).join("\n");

describe("parseSessionText", () => {
  it("separates the header from entries", () => {
    const raw = parseSessionText(jsonl);
    expect(raw.header?.id).toBe("sess-1");
    expect(raw.entries).toHaveLength(entries.length);
    expect(raw.badLines).toHaveLength(0);
  });

  it("keeps corrupt lines aside instead of throwing", () => {
    const raw = parseSessionText(`${jsonl}\n{not json`);
    expect(raw.badLines).toHaveLength(1);
    expect(raw.badLines[0]!.line).toBe(entries.length + 2);
  });

  it("survives blank lines and trailing newlines", () => {
    const raw = parseSessionText(`\n\n${jsonl}\n\n`);
    expect(raw.entries).toHaveLength(entries.length);
    expect(raw.badLines).toHaveLength(0);
  });
});

describe("adaptSession", () => {
  const { trace, skipped } = adaptSession(parseSessionText(jsonl), { file: "/tmp/sess-1.jsonl" });
  const byName = (name: string) => trace.spans.find((s) => s.name === name && s.kind !== "thiiing");

  it("produces a root agent span covering the session", () => {
    const forest = buildForest(trace.spans);
    expect(forest.filter((n) => n.span.parentId === null)).toHaveLength(1);
    const root = forest[0]!.span;
    expect(root.kind).toBe("agent");
    expect(root.start).toBe(Date.parse("2026-01-01T00:00:00.000Z"));
    expect(root.end).toBe(Date.parse("2026-01-01T00:00:24.000Z"));
  });

  it("names the trace from the first user message", () => {
    expect(trace.name).toBe("Find the failing test");
  });

  it("maps assistant messages to llm spans with usage and model", () => {
    const llms = trace.spans.filter((s) => s.kind === "llm");
    expect(llms).toHaveLength(2);
    expect(llms[0]!.model).toBe("claude-sonnet-4-5");
    expect(llms[0]!.usage).toMatchObject({ input: 1200, output: 80, totalTokens: 1280, cost: 0.02 });
  });

  it("parents tool results under the assistant that requested them", () => {
    const read = trace.spans.find((s) => s.kind === "tool" && s.name === "read");
    expect(read).toBeDefined();
    const parent = trace.spans.find((s) => s.id === read!.parentId);
    expect(parent!.kind).toBe("llm");
    expect(parent!.content?.some((c) => c.type === "toolCall" && c.name === "read")).toBe(true);
  });

  it("computes real tool durations from request to result", () => {
    const bash = trace.spans.find((s) => s.name === "bash")!;
    expect(bash.start).toBe(1767225605000);
    expect(bash.end).toBe(1767225612000);
    expect(bash.end! - bash.start).toBe(7000);
  });

  it("carries tool arguments onto the tool span", () => {
    const bash = trace.spans.find((s) => s.name === "bash")!;
    expect(bash.attributes?.input).toEqual({ command: "pnpm test" });
  });

  it("marks failed tools as errors with a message", () => {
    const read = trace.spans.find((s) => s.name === "read")!;
    expect(read.status).toBe("error");
    expect(read.errorMessage).toContain("ENOENT");
  });

  it("nests subagent calls under their tool span", () => {
    const glob = trace.spans.find((s) => s.name === "glob");
    expect(glob).toBeDefined();
    expect(glob!.attributes?.nested).toBe(true);
    expect(glob!.end! - glob!.start).toBe(30);
  });

  it("creates thinking spans as children of the llm span", () => {
    const thinking = trace.spans.filter((s) => s.kind === "thinking");
    expect(thinking).toHaveLength(1);
    const parent = trace.spans.find((s) => s.id === thinking[0]!.parentId)!;
    expect(parent.kind).toBe("llm");
  });

  it("recovers real LLM latency from the parent message timestamp", () => {
    const llms = trace.spans.filter((s) => s.kind === "llm");
    // First llm span: user message at :02 -> assistant response at :05.
    expect(llms[0]!.start).toBe(Date.parse("2026-01-01T00:00:02.000Z"));
    expect(llms[0]!.end! - llms[0]!.start).toBe(3000);
    expect(llms[0]!.attributes?.durationMs).toBe(3000);
  });

  it("does not overlap llm spans with their tool children", () => {
    const llms = trace.spans.filter((s) => s.kind === "llm");
    const tools = trace.spans.filter((s) => s.kind === "tool" && s.status !== "running");
    for (const llm of llms) {
      for (const tool of tools) {
        if (llm.end === null || tool.end === null) continue;
        const overlap = Math.min(llm.end, tool.end) - Math.max(llm.start, tool.start);
        expect(overlap).toBeLessThanOrEqual(0);
      }
    }
  });

  it("measures llm latency from the parent's completion, not its creation", () => {
    // Regression guard: session files store `message.timestamp` at request time
    // for assistant messages, so using it as the span end (or using the parent's
    // message timestamp as the start) silently collapses LLM spans to the
    // sub-100ms skew between two writes. Real pi traffic shows seconds.
    const llm = trace.spans.find((s) => s.kind === "llm")!;
    expect(llm.end! - llm.start).toBeGreaterThan(1000);
  });

  it("rolls up totals", () => {
    expect(trace.totals.llmCalls).toBe(2);
    expect(trace.totals.toolCalls).toBe(3);
    expect(trace.totals.errors).toBe(1);
    expect(trace.totals.totalTokens).toBe(1280 + 1440);
    expect(trace.totals.cost).toBeCloseTo(0.02);
    expect(trace.totals.durationMs).toBe(24000);
  });

  it("reports no structural issues for a well-formed session", () => {
    expect(trace.issues).toEqual([]);
  });

  it("skips model_change and thinking_level_change spans? no — keeps model changes", () => {
    expect(trace.spans.some((s) => s.name.startsWith("model ·"))).toBe(true);
    expect(skipped["session_info"]).toBeUndefined();
  });
});

describe("adaptSession edge cases", () => {
  it("handles a session with no messages", () => {
    const { trace } = adaptSession(parseSessionText(JSON.stringify(header)));
    expect(trace.spans).toHaveLength(1);
    expect(trace.spans[0]!.kind).toBe("agent");
    expect(trace.issues.map((i) => i.code)).not.toContain("empty-trace");
  });

  it("chains v1 entries linearly when parentIds are absent", () => {
    const v1header = { ...header, version: 1 };
    const v1entries = entries.map(({ parentId: _p, ...rest }) => rest);
    const { trace } = adaptSession(parseSessionText([v1header, ...v1entries].map((e) => JSON.stringify(e)).join("\n")));
    const flat = flattenForest(buildForest(trace.spans));
    expect(flat.length).toBeGreaterThan(3);
    expect(trace.spans.filter((s) => s.parentId === null)).toHaveLength(1);
  });

  it("records an issue when an entry points at an unknown parent", () => {
    const broken = { ...entries[1], parentId: "ghost" };
    const { trace } = adaptSession(
      parseSessionText([JSON.stringify(header), JSON.stringify(broken)].join("\n")),
    );
    expect(trace.issues.some((i) => i.code === "orphan-span")).toBe(true);
  });
});

/**
 * The fixture above predates `message.durationMs` on tool results, so it only
 * exercises the fallback. Real pi traffic carries the field on every assistant
 * and every toolResult (`durationMs` present on 1,859/1,859 and 1,020/1,020
 * messages of one recorded session), and there the old start -- the owning
 * assistant message's *request* instant -- put every tool span on top of its
 * llm parent: 1,019 of 1,019 tool spans overlapped, and the median tool read
 * 5.7s wide for a 51ms tool. This fixture is shaped like that traffic.
 */
describe("tool spans placed by their declared duration", () => {
  const realtimeEntries = [
    {
      type: "message",
      id: "r1",
      parentId: null,
      timestamp: "2026-01-01T00:00:02.000Z",
      message: {
        role: "user",
        content: "run the tests",
        timestamp: 1767225602000,
      },
    },
    {
      // The model took 5.0s to generate; its request went out at 00:00:02.
      type: "message",
      id: "r2",
      parentId: "r1",
      timestamp: "2026-01-01T00:00:07.000Z",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "pnpm test" } }],
        api: "anthropic-messages",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        stopReason: "toolUse",
        usage: { input: 900, output: 50, totalTokens: 950 },
        timestamp: 1767225602000,
        durationMs: 5000,
      },
    },
    {
      // The tool itself ran for 40ms, finishing at 00:00:07.040.
      type: "message",
      id: "r3",
      parentId: "r2",
      timestamp: "2026-01-01T00:00:07.040Z",
      message: {
        role: "toolResult",
        toolCallId: "c1",
        toolName: "bash",
        content: [{ type: "text", text: "all tests pass" }],
        isError: false,
        timestamp: 1767225607040,
        durationMs: 40,
      },
    },
  ];

  const text = [header, ...realtimeEntries].map((e) => JSON.stringify(e)).join("\n");
  const realtime = adaptSession(parseSessionText(text)!).trace;

  it("draws a tool as wide as the tool ran, not as long as the model took", () => {
    const tool = realtime.spans.find((s) => s.kind === "tool")!;
    expect(tool.end! - tool.start).toBe(40);
    expect(tool.attributes?.durationMs).toBe(40);
  });

  it("leaves the tool span inside its llm parent", () => {
    const llm = realtime.spans.find((s) => s.kind === "llm")!;
    const tool = realtime.spans.find((s) => s.kind === "tool")!;
    const overlap = Math.min(llm.end!, tool.end!) - Math.max(llm.start, tool.start);
    expect(overlap).toBeLessThanOrEqual(0);
    // The llm keeps its own 5s width; the two are not the same measurement.
    expect(llm.end! - llm.start).toBe(5000);
  });

  it("falls back to the request instant when a file predates durationMs", () => {
    // The older fixture has no `durationMs` on its tool result; there the tool
    // span still starts at the owning message's request instant, which is the
    // 7s the legacy assertions above expect.
    const legacy = adaptSession(parseSessionText(jsonl)!).trace;
    const tool = legacy.spans.find((s) => s.kind === "tool" && s.name === "bash")!;
    expect(tool.end! - tool.start).toBe(7000);
    expect(tool.attributes?.durationMs).toBeUndefined();
  });
});

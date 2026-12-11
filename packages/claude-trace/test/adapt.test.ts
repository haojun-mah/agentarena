import { describe, expect, it } from "vitest";
import { readableTrace } from "@agentarena/schema";
import { adaptTranscript, parseTranscriptText } from "../src/index.js";
import type { RawRecord } from "../src/index.js";

/**
 * Fixtures are hand-written but field-for-field copies of real Claude Code
 * records (verified against 14 transcripts on this machine for shape, key order
 * and the one-block-per-record assistant convention). They are synthetic because
 * a real transcript is somebody's work: prompts, file contents and command output
 * are not test data to publish in a repo.
 */

const SESSION = "a1b2c3d4-0000-4000-8000-000000000001";
const CWD = "/home/dev/code/demo";

/** One assistant content block, as the CLI writes it: a separate record each. */
function assistantBlock(
  uuid: string,
  parent: string,
  at: string,
  messageId: string,
  block: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): RawRecord {
  return {
    type: "assistant",
    uuid,
    parentUuid: parent,
    timestamp: at,
    sessionId: SESSION,
    cwd: CWD,
    version: "2.0.14",
    gitBranch: "main",
    isSidechain: false,
    userType: "external",
    requestId: "req_1",
    message: {
      id: messageId,
      type: "message",
      role: "assistant",
      model: "claude-sonnet-4-5",
      content: [block],
      stop_reason: "tool_use",
      usage: {
        input_tokens: 1200,
        cache_creation_input_tokens: 100,
        cache_read_input_tokens: 2000,
        output_tokens: 80,
      },
    },
    ...extra,
  };
}

function prompt(uuid: string, at: string, text: string, promptId: string): RawRecord {
  return {
    type: "user",
    uuid,
    parentUuid: null,
    timestamp: at,
    sessionId: SESSION,
    cwd: CWD,
    version: "2.0.14",
    promptId,
    promptSource: "typed",
    isSidechain: false,
    userType: "external",
    message: { role: "user", content: text },
  };
}

function toolResult(
  uuid: string,
  parent: string,
  at: string,
  toolUseId: string,
  text: string,
  extra: Record<string, unknown> = {},
): RawRecord {
  return {
    type: "user",
    uuid,
    parentUuid: parent,
    timestamp: at,
    sessionId: SESSION,
    cwd: CWD,
    version: "2.0.14",
    isSidechain: false,
    userType: "external",
    toolUseResult: { stdout: text, stderr: "" },
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: toolUseId, content: text }],
    },
    ...extra,
  };
}

const TURN_DURATION: RawRecord = {
  type: "system",
  subtype: "turn_duration",
  durationMs: 12_000,
  messageCount: 6,
  parentUuid: "u3",
  timestamp: "2026-01-01T00:00:16.000Z",
  sessionId: SESSION,
  isMeta: false,
};

/**
 * A complete turn: prompt, one message with thinking + text + one tool call
 * written as three records, the tool result, and the harness's own turn timing.
 */
function oneTurn(): RawRecord[] {
  return [
    prompt("u0", "2026-01-01T00:00:00.000Z", "Fix the failing test", "p1"),
    assistantBlock("u1", "u0", "2026-01-01T00:00:04.000Z", "msg_1", {
      type: "thinking",
      thinking: "I should run the suite first.",
      signature: "sig",
    }),
    assistantBlock("u2", "u1", "2026-01-01T00:00:04.100Z", "msg_1", {
      type: "text",
      text: "Running the suite.",
    }),
    assistantBlock("u3", "u2", "2026-01-01T00:00:04.200Z", "msg_1", {
      type: "tool_use",
      id: "toolu_01",
      name: "Bash",
      input: { command: "pnpm test" },
    }),
    toolResult("u4", "u3", "2026-01-01T00:00:12.000Z", "toolu_01", "2 failed", {
      toolUseResult: {
        stdout: "2 failed",
        stderr: "",
        interrupted: false,
        isImage: false,
        noOutputExpected: false,
      },
    }),
    TURN_DURATION,
  ];
}

function adapt(records: RawRecord[]) {
  return adaptTranscript({ records, badLines: [] });
}

describe("shapes", () => {
  it("builds agent → message → llm → tool with thinking nested under the step", () => {
    const { trace } = adapt(oneTurn());
    const byKind = new Map<string, string[]>();
    for (const span of trace.spans) {
      byKind.set(span.kind, [...(byKind.get(span.kind) ?? []), span.name]);
    }
    expect(byKind.get("agent")).toHaveLength(1);
    expect(byKind.get("message")).toEqual(["user"]);
    expect(byKind.get("llm")).toEqual(["claude-sonnet-4-5"]);
    expect(byKind.get("tool")).toEqual(["Bash"]);
    expect(byKind.get("thinking")).toEqual(["thinking"]);

    const step = trace.spans.find((span) => span.kind === "llm")!;
    const turn = trace.spans.find((span) => span.kind === "message")!;
    const tool = trace.spans.find((span) => span.kind === "tool")!;
    const thinking = trace.spans.find((span) => span.kind === "thinking")!;
    const root = trace.spans.find((span) => span.kind === "agent")!;
    expect(turn.parentId).toBe(root.id);
    expect(step.parentId).toBe(turn.id);
    expect(tool.parentId).toBe(step.id);
    expect(thinking.parentId).toBe(step.id);
  });

  it("groups one message written as three records into one step, keeping the request latency", () => {
    const { trace } = adapt(oneTurn());
    const step = trace.spans.find((span) => span.kind === "llm")!;
    // Request issued at the prompt (00:00.000), response blocks persisted at
    // 00:04.000-00:04.200: the span starts at the request, ends at the last block.
    expect(step.start).toBe(Date.parse("2026-01-01T00:00:00.000Z"));
    expect(step.end).toBe(Date.parse("2026-01-01T00:00:04.200Z"));
    expect(step.attributes?.blockRecords).toBe(3);
    expect(step.attributes?.startAnchor).toBe("prompt");
    expect((step.attributes?.contentTypes as string[]).join(",")).toBe("thinking,text,tool_use");
    expect(step.attributes?.hasToolCalls).toBe(true);
  });

  it("reads usage from the first record only, so a block-split message is not double counted", () => {
    const { trace } = adapt(oneTurn());
    const step = trace.spans.find((span) => span.kind === "llm")!;
    expect(step.usage).toEqual({
      input: 1200,
      output: 80,
      cacheRead: 2000,
      cacheWrite: 100,
      totalTokens: 3380,
    });
    expect(trace.totals.totalTokens).toBe(3380);
    expect(trace.totals.llmCalls).toBe(1);
  });

  it("closes the tool span between the call record and the result record", () => {
    const { trace } = adapt(oneTurn());
    const tool = trace.spans.find((span) => span.kind === "tool")!;
    expect(tool.start).toBe(Date.parse("2026-01-01T00:00:04.200Z"));
    expect(tool.end).toBe(Date.parse("2026-01-01T00:00:12.000Z"));
    expect(tool.status).toBe("ok");
    expect(tool.content?.[0]).toMatchObject({ type: "toolResult", toolCallId: "toolu_01", text: "2 failed" });
  });

  it("starts each tool at its own block record when one message issues two calls", () => {
    // Real shape (verified, 5 of 49 spans in one transcript): a message's two
    // tool_use blocks arrive in two records 0.5s apart, and the first tool runs
    // in that gap. Stamping both calls with the message's last record made the
    // first span zero-width and hid its execution time entirely.
    const records: RawRecord[] = [
      prompt("u0", "2026-01-01T00:00:00.000Z", "Run both", "p1"),
      assistantBlock("u1", "u0", "2026-01-01T00:00:04.000Z", "msg_1", {
        type: "tool_use",
        id: "toolu_a",
        name: "Bash",
        input: { command: "ls" },
      }),
      toolResult("u2", "u1", "2026-01-01T00:00:04.400Z", "toolu_a", "a b c"),
      assistantBlock("u3", "u2", "2026-01-01T00:00:05.000Z", "msg_1", {
        type: "tool_use",
        id: "toolu_b",
        name: "Read",
        input: { file_path: "/tmp/x" },
      }),
      toolResult("u4", "u3", "2026-01-01T00:00:05.900Z", "toolu_b", "contents"),
    ];
    const { trace } = adapt(records);
    const tools = trace.spans.filter((span) => span.kind === "tool").sort((a, b) => a.start - b.start);
    expect(tools.map((span) => span.name)).toEqual(["Bash", "Read"]);
    expect(tools[0]!.start).toBe(Date.parse("2026-01-01T00:00:04.000Z"));
    expect(tools[0]!.end! - tools[0]!.start).toBe(400);
    expect(tools[1]!.start).toBe(Date.parse("2026-01-01T00:00:05.000Z"));
    expect(tools[1]!.end! - tools[1]!.start).toBe(900);
    // Both still belong to the one step that issued them.
    const step = trace.spans.find((span) => span.kind === "llm")!;
    expect(tools.every((span) => span.parentId === step.id)).toBe(true);
  });

  it("places thinking at its own block's instant, not the message start", () => {
    const records: RawRecord[] = [
      prompt("u0", "2026-01-01T00:00:00.000Z", "Think", "p1"),
      assistantBlock("u1", "u0", "2026-01-01T00:00:04.000Z", "msg_1", {
        type: "thinking",
        thinking: "hmm",
        signature: "s",
      }),
      assistantBlock("u2", "u1", "2026-01-01T00:00:30.000Z", "msg_1", { type: "text", text: "done" }),
    ];
    const { trace } = adapt(records);
    const thinking = trace.spans.find((span) => span.kind === "thinking")!;
    expect(thinking.start).toBe(Date.parse("2026-01-01T00:00:04.000Z"));
    expect(thinking.end).toBe(thinking.start);
  });

  it("does not stretch the step over the tool it called", () => {
    const { trace } = adapt(oneTurn());
    const step = trace.spans.find((span) => span.kind === "llm")!;
    const tool = trace.spans.find((span) => span.kind === "tool")!;
    // The response was written before the tool ran; a parent that swallowed the
    // tool's 8s would report generation time that was really waiting.
    expect(step.end! < tool.end!).toBe(true);
  });
});

describe("CLI plumbing", () => {
  it("does not turn a /model command into a user turn", () => {
    // Real shape: a slash command is three plain-string user records sharing one
    // promptId. Treating them as prompts invented turns named "user" whose text
    // was "<command-name>/model</command-name>" — 13 of 37 string-content user
    // records across the real transcripts are this plumbing.
    const records: RawRecord[] = [
      { ...prompt("u0", "2026-01-01T00:00:00.000Z", "<command-name>/model</command-name>", "p-plumb") },
      { ...prompt("u1", "2026-01-01T00:00:00.100Z", "<local-command-stdout>Set model", "p-plumb") },
      prompt("u2", "2026-01-01T00:00:01.000Z", "Now do the real work", "p1"),
    ];
    const { trace, skipped } = adapt(records);
    const turns = trace.spans.filter((span) => span.kind === "message" && span.attributes?.role === "user");
    expect(turns).toHaveLength(1);
    expect(turns[0]!.id).toBe(trace.spans.find((span) => span.attributes?.promptId === "p1")!.id);
    // The plumbing is still visible, as notices, not as turns.
    const notices = trace.spans.filter((span) => span.kind === "message" && span.attributes?.role === "notice");
    expect(notices).toHaveLength(2);
    expect(notices.every((span) => (span.attributes as Record<string, unknown>).plumbing === true)).toBe(true);
    expect(skipped["user:duplicate-prompt"] ?? 0).toBe(0);
  });

  it("keeps a real prompt that merely contains angle brackets", () => {
    const records: RawRecord[] = [
      prompt("u0", "2026-01-01T00:00:00.000Z", "why does <div> collapse here?", "p1"),
    ];
    const { trace } = adapt(records);
    const turns = trace.spans.filter((span) => span.kind === "message" && span.attributes?.role === "user");
    expect(turns).toHaveLength(1);
  });

  it("does not attach a notice to a promptId that has no turn", () => {
    const records: RawRecord[] = [
      prompt("u0", "2026-01-01T00:00:00.000Z", "<bash-input>ls</bash-input>", "p-orphan"),
    ];
    const { trace } = adapt(records);
    const notice = trace.spans.find((span) => span.attributes?.role === "notice")!;
    expect(notice.attributes?.promptId).toBeUndefined();
  });
});

describe("turns", () => {
  it("keeps the harness's own turn duration beside the derived one", () => {
    const { trace } = adapt(oneTurn());
    const turn = trace.spans.find((span) => span.kind === "message")!;
    expect(turn.attributes?.declaredDurationMs).toBe(12_000);
    expect(turn.attributes?.declaredMessageCount).toBe(6);
    expect(turn.attributes?.durationMs).toBe(12_000);
    // The turn's window is the harness's own measurement. The `system` record was
    // written at 16.0s (4s after the turn ended) and that write gap is not turn
    // time, so the span stops at the declared 12s.
    expect(turn.end! - turn.start).toBe(12_000);
  });

  it("extends a turn to the declared duration when the records stop earlier", () => {
    const records = oneTurn().filter((record) => record.type !== "system");
    const withDeclared: RawRecord[] = [
      ...records,
      { ...TURN_DURATION, durationMs: 30_000, parentUuid: "u4" },
    ];
    const { trace } = adapt(withDeclared);
    const turn = trace.spans.find((span) => span.kind === "message")!;
    expect(turn.end! - turn.start).toBe(30_000);
    expect(turn.attributes?.durationMs).toBe(30_000);
  });

  it("keeps the derived duration and says so when the harness never declared one", () => {
    const { trace } = adapt(oneTurn().filter((record) => record.type !== "system"));
    const turn = trace.spans.find((span) => span.kind === "message")!;
    expect(turn.attributes?.declaredDurationMs).toBeUndefined();
    expect(turn.attributes?.durationMs).toBe(12_000);
  });

  it("opens a second turn from the second prompt and parents its step correctly", () => {
    const records: RawRecord[] = [
      ...oneTurn(),
      prompt("u10", "2026-01-01T00:01:00.000Z", "And now the second one", "p2"),
      assistantBlock("u11", "u10", "2026-01-01T00:01:05.000Z", "msg_2", {
        type: "text",
        text: "Done.",
      }),
    ];
    const { trace } = adapt(records);
    const turns = trace.spans.filter((span) => span.kind === "message");
    expect(turns).toHaveLength(2);
    const second = turns.find((span) => span.attributes?.promptId === "p2")!;
    const step = trace.spans.find((span) => span.attributes?.messageId === "msg_2")!;
    expect(step.parentId).toBe(second.id);
    expect(second.end! - second.start).toBe(5_000);
  });

  it("resolves a prompt id through the parent chain when the record has none", () => {
    // `system`/`turn_duration` and `attachment` records carry no promptId.
    const { trace } = adapt(oneTurn());
    const turn = trace.spans.find((span) => span.kind === "message")!;
    expect(turn.attributes?.declaredDurationMs).toBe(12_000);
    expect(trace.spans.filter((span) => span.kind === "message")).toHaveLength(1);
  });
});

describe("interrupts and failures", () => {
  it("marks the turn cancelled and the open tool call cancelled at the interrupt", () => {
    const records: RawRecord[] = [
      prompt("u0", "2026-01-01T00:00:00.000Z", "Restore the database", "p1"),
      assistantBlock("u1", "u0", "2026-01-01T00:00:04.000Z", "msg_1", {
        type: "tool_use",
        id: "toolu_01",
        name: "Bash",
        input: { command: "pg_resetwal" },
      }),
      prompt("u2", "2026-01-01T00:10:00.000Z", "[Request interrupted by user for tool use]", "p1"),
    ];
    // The interrupt is written as a user record whose content is a text block.
    (records[2] as RawRecord).message = {
      role: "user",
      content: [{ type: "text", text: "[Request interrupted by user for tool use]" }],
    };
    const { trace } = adapt(records);
    const turn = trace.spans.find((span) => span.kind === "message" && span.attributes?.role === "user")!;
    const notice = trace.spans.find((span) => span.name === "interrupt")!;
    const tool = trace.spans.find((span) => span.kind === "tool")!;
    expect(turn.status).toBe("cancelled");
    expect(turn.attributes?.interruptedAt).toBe(Date.parse("2026-01-01T00:10:00.000Z"));
    expect(notice.status).toBe("cancelled");
    expect(notice.attributes?.role).toBe("interrupt");
    // The call never got a result, so it is closed at the interrupt rather than
    // left running forever or given a made-up duration.
    expect(tool.status).toBe("cancelled");
    expect(tool.end).toBe(Date.parse("2026-01-01T00:10:00.000Z"));
  });

  it("leaves an unresolved call running, with an issue, when the log just ends", () => {
    const records = oneTurn().filter((record) => record.type !== "system").slice(0, 4);
    const { trace } = adapt(records);
    const tool = trace.spans.find((span) => span.kind === "tool")!;
    expect(tool.end).toBeNull();
    expect(tool.status).toBe("running");
    expect(trace.issues.some((issue) => /no result record/.test(issue.message))).toBe(true);
  });

  it("does not let an interrupt notice open a turn", () => {
    const records: RawRecord[] = [
      prompt("u0", "2026-01-01T00:00:00.000Z", "go", "p1"),
      {
        ...prompt("u1", "2026-01-01T00:00:05.000Z", "", "p1"),
        message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] },
      },
    ];
    const { trace } = adapt(records);
    expect(trace.spans.filter((span) => span.kind === "message" && span.attributes?.role === "user")).toHaveLength(1);
  });

  it("treats a rejected tool call as cancelled, not as a tool error", () => {
    const records = oneTurn();
    // The CLI replaces the structured detail with a plain sentence on rejection.
    records[4] = {
      ...toolResult("u4", "u3", "2026-01-01T00:00:12.000Z", "toolu_01", "The user doesn't want to proceed"),
      toolUseResult: "User rejected tool use",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_01", content: "The user doesn't want to proceed", is_error: true },
        ],
      },
    };
    const { trace } = adapt(records);
    const tool = trace.spans.find((span) => span.kind === "tool")!;
    expect(tool.status).toBe("cancelled");
    expect(tool.errorMessage).toBe("user rejected the tool call");
  });

  it("treats a real tool error as an error span", () => {
    const records = oneTurn();
    records[4] = {
      ...records[4]!,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_01", content: "ENOENT", is_error: true }],
      },
    };
    const { trace } = adapt(records);
    const tool = trace.spans.find((span) => span.kind === "tool")!;
    expect(tool.status).toBe("error");
    expect(trace.totals.errors).toBe(1);
  });

  it("renders a synthetic API error as an error step with a zero-width fallback", () => {
    const records: RawRecord[] = [
      prompt("u0", "2026-01-01T00:00:00.000Z", "hi", "p1"),
      assistantBlock(
        "u1",
        "u0",
        "2026-01-01T00:40:00.000Z",
        "msg_err",
        { type: "text", text: "Not logged in · Please run /login" },
        {
          isApiErrorMessage: true,
          error: "authentication_failed",
          message: {
            id: "msg_err",
            role: "assistant",
            model: "<synthetic>",
            type: "message",
            content: [{ type: "text", text: "Not logged in · Please run /login" }],
            stop_reason: "stop_sequence",
            usage: {
              input_tokens: 0,
              output_tokens: 0,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
            } as never,
          },
        },
      ),
    ];
    const { trace } = adapt(records);
    const step = trace.spans.find((span) => span.kind === "llm")!;
    expect(step.status).toBe("error");
    expect(step.errorMessage).toBe("authentication_failed");
    expect(step.model).toBeUndefined();
    // No request happened, so the span must not claim the 40 minutes the CLI took
    // to notice: it is a point in time.
    expect(step.end! - step.start).toBe(0);
    expect(step.attributes?.synthetic).toBe(true);
  });

  it("records the anchor kind when a step's start is a tool result, not a prompt", () => {
    const records: RawRecord[] = [
      prompt("u0", "2026-01-01T00:00:00.000Z", "go", "p1"),
      assistantBlock("u1", "u0", "2026-01-01T00:00:04.000Z", "msg_1", {
        type: "tool_use",
        id: "toolu_01",
        name: "Read",
        input: { file_path: "/x" },
      }),
      toolResult("u2", "u1", "2026-01-01T00:00:06.000Z", "toolu_01", "contents"),
      assistantBlock("u3", "u2", "2026-01-01T00:00:09.000Z", "msg_2", { type: "text", text: "Found it." }),
    ];
    const { trace } = adapt(records);
    const cont = trace.spans.find((span) => span.attributes?.messageId === "msg_2")!;
    expect(cont.attributes?.startAnchor).toBe("tool-result");
    expect(cont.start).toBe(Date.parse("2026-01-01T00:00:06.000Z"));
  });
});

describe("notices, sidechains and unmapped records", () => {
  it("gives an attachment a note span and counts it as skipped rather than inventing a step", () => {
    const records: RawRecord[] = [
      prompt("u0", "2026-01-01T00:00:00.000Z", "go", "p1"),
      {
        type: "attachment",
        uuid: "a1",
        parentUuid: "u0",
        timestamp: "2026-01-01T00:00:00.500Z",
        sessionId: SESSION,
        attachment: { type: "task_reminder", content: "4 tasks pending" },
      },
      assistantBlock("u1", "a1", "2026-01-01T00:00:04.000Z", "msg_1", { type: "text", text: "ok" }),
    ];
    const { trace, skipped } = adapt(records);
    expect(skipped["attachment:task_reminder"]).toBe(1);
    // No span is invented for injected context, but a reader of the trace can
    // still see that the next request carried it.
    const root = trace.spans.find((span) => span.kind === "agent")!;
    expect(root.attributes?.injectedContext).toEqual({ task_reminder: 1 });
    expect(trace.spans.some((span) => span.attributes?.attachmentType !== undefined)).toBe(false);
  });

  it("keeps bookkeeping records out of the span tree entirely", () => {
    const records: RawRecord[] = [
      ...oneTurn(),
      { type: "last-prompt", lastPrompt: "Fix the failing test", leafUuid: "u4", sessionId: SESSION },
      { type: "queue-operation", operation: "enqueue", timestamp: "2026-01-01T00:00:00.000Z", sessionId: SESSION },
      { type: "mode", mode: "normal", sessionId: SESSION },
      { type: "file-history-snapshot", messageId: "m", snapshot: { trackedFileBackups: {} } },
    ];
    const { trace } = adapt(records);
    // agent + turn + step + thinking + tool: the four bookkeeping records add
    // nothing, and `last-prompt` in particular is a duplicate of the prompt.
    expect(trace.spans).toHaveLength(5);
    expect(trace.spans.every((span) => span.kind !== "unknown")).toBe(true);
  });

  it("collapses subagent records into one span and says the content is unmapped", () => {
    const records: RawRecord[] = [
      prompt("u0", "2026-01-01T00:00:00.000Z", "go", "p1"),
      { ...assistantBlock("s1", "u0", "2026-01-01T00:00:04.000Z", "msg_s", { type: "text", text: "sub" }), isSidechain: true },
      assistantBlock("u1", "u0", "2026-01-01T00:00:05.000Z", "msg_1", { type: "text", text: "ok" }),
    ];
    const { trace } = adapt(records);
    const side = trace.spans.find((span) => span.name === "subagent transcript (unmapped)");
    expect(side?.attributes?.records).toBe(1);
    expect(trace.issues.some((issue) => /subagent/.test(issue.message))).toBe(true);
  });
});

describe("trace identity", () => {
  it("names the trace from the transcript body, not the directory name", () => {
    const { trace } = adapt([
      { type: "ai-title", aiTitle: "Restore the second brain", sessionId: SESSION },
      ...oneTurn(),
    ]);
    expect(trace.name).toBe("Restore the second brain");
  });

  it("falls back to the first prompt, then to the cwd basename", () => {
    const first = adapt(oneTurn()).trace;
    expect(first.name).toBe("Fix the failing test");
    const bare = adapt([assistantBlock("u1", "u0", "2026-01-01T00:00:04.000Z", "msg_1", { type: "text", text: "x" })]).trace;
    expect(bare.name).toBe("demo");
  });

  it("is stable across adapts of the same session, so republication is an upsert", () => {
    const a = adapt(oneTurn()).trace;
    const b = adapt(oneTurn()).trace;
    expect(b.id).toBe(a.id);
    expect(b.spans.map((span) => span.id)).toEqual(a.spans.map((span) => span.id));
  });

  it("says which harness wrote the trace, and repeats it per span", () => {
    // The source field used to say "unknown" and explain itself in an attribute,
    // because the schema's union had no `claude-code`. Now that a harness name is
    // a validated string, the trace declares what wrote it and the attribute is
    // the span-level copy, not the only copy.
    const { trace } = adapt(oneTurn());
    expect(trace.source.harness).toBe("claude-code");
    const root = trace.spans.find((span) => span.kind === "agent")!;
    expect(root.attributes?.harness).toBe("claude-code");
    expect(root.attributes?.harnessLabel).toBe("claude-code");
    expect(root.tags).toContain("harness:claude-code");
  });

  it("survives a round trip through the schema's own repair boundary", () => {
    // The field that says which harness wrote a trace must not be the field an
    // unfamiliar harness cannot use: this is what the Rust server rejected and
    // what `readableTrace` used to rewrite. Both are exercised here.
    const { trace } = adapt(oneTurn());
    const { trace: repaired, repairs } = readableTrace(JSON.parse(JSON.stringify(trace)));
    expect(repaired.source.harness).toBe("claude-code");
    expect(repairs).toEqual([]);
  });

  it("passes the schema's own validator", () => {
    const { trace } = adapt(oneTurn());
    expect(trace.issues.filter((issue) => issue.severity === "error")).toEqual([]);
    expect(trace.spans.every((span) => span.traceId === trace.id)).toBe(true);
  });
});

describe("bad input", () => {
  it("skips unparseable lines and reports them once", () => {
    const text = [
      JSON.stringify(prompt("u0", "2026-01-01T00:00:00.000Z", "go", "p1")),
      '{"type":"assistant","message":',
      JSON.stringify(assistantBlock("u1", "u0", "2026-01-01T00:00:04.000Z", "msg_1", { type: "text", text: "ok" })),
    ].join("\n");
    const parsed = parseTranscriptText(text);
    expect(parsed.records).toHaveLength(2);
    expect(parsed.badLines).toHaveLength(1);
    const { trace } = adaptTranscript(parsed);
    expect(trace.issues.some((issue) => /unparseable line/.test(issue.message))).toBe(true);
  });

  it("survives records with no timestamp at all", () => {
    const { trace } = adapt([{ type: "mode", mode: "normal" }, { type: "ai-title", aiTitle: "t" }]);
    expect(trace.spans).toHaveLength(1);
    expect(trace.spans[0]!.kind).toBe("agent");
    expect(Number.isFinite(trace.startedAt)).toBe(true);
  });
});

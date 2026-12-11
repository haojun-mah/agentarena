import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Trace } from "@agentarena/schema";
import { postTrace, resolveFiles, scan, watch, type WatchState } from "../src/watch.js";

let root: string;
let server: Server | undefined;
let received: Trace[] = [];
let respond: (body: string) => { status: number; body: string } = () => ({ status: 201, body: '{"id":"ok"}' });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "agentarena-watch-"));
  received = [];
  respond = () => ({ status: 201, body: '{"id":"ok"}' });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
});

/**
 * A real route shape: `POST /api/runs` takes a whole trace and answers 201 with
 * the id, which is what both servers implement. The stub checks the two things a
 * client can get wrong — the path and the content type — and records the body.
 */
async function startStub(): Promise<string> {
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      if (request.method !== "POST" || request.url !== "/api/runs") {
        response.writeHead(404).end('{"error":"not_found"}');
        return;
      }
      const body = Buffer.concat(chunks).toString("utf8");
      if (!request.headers["content-type"]?.includes("application/json")) {
        response.writeHead(415).end('{"error":"unsupported_media_type"}');
        return;
      }
      received.push(JSON.parse(body) as Trace);
      const answer = respond(body);
      response.writeHead(answer.status, { "content-type": "application/json" }).end(answer.body);
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const { port } = server!.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

/**
 * A transcript for one session. `sessionId` is unique per file on real machines
 * (it is a UUID the CLI generates per session, and the file is named after it),
 * so the fixture makes it explicit rather than sharing one across files.
 */
function transcript(promptId: string, prompt: string, sessionId = "sess-1"): string {
  const base = {
    sessionId,
    cwd: "/home/dev/code/demo",
    version: "2.0.14",
    isSidechain: false,
  };
  return [
    JSON.stringify({
      ...base,
      type: "user",
      uuid: `${promptId}-u0`,
      parentUuid: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      promptId,
      message: { role: "user", content: prompt },
    }),
    JSON.stringify({
      ...base,
      type: "assistant",
      uuid: `${promptId}-u1`,
      parentUuid: `${promptId}-u0`,
      timestamp: "2026-01-01T00:00:04.000Z",
      requestId: "req_1",
      message: {
        id: `${promptId}-msg`,
        role: "assistant",
        model: "claude-sonnet-4-5",
        type: "message",
        content: [{ type: "text", text: "working on it" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    }),
  ].join("\n") + "\n";
}

async function writeSession(project: string, name: string, body: string, ageMs = 0): Promise<string> {
  const dir = join(root, project);
  await mkdir(dir, { recursive: true });
  const file = join(dir, name);
  await writeFile(file, body, "utf8");
  if (ageMs > 0) {
    const when = new Date(Date.now() - ageMs);
    await utimes(file, when, when);
  }
  return file;
}

function freshState(): WatchState {
  return { followers: new Map(), published: 0, errors: 0, seen: new Set() };
}

describe("postTrace", () => {
  it("posts a whole trace to /api/runs and accepts 201", async () => {
    const url = await startStub();
    const state = freshState();
    const file = await writeSession("-home-dev-code-demo", "s1.jsonl", transcript("p1", "hello"));
    await scan(root, state, { root, url, onTrace: undefined });
    const trace = received[0]!;
    expect(trace.spans.length).toBeGreaterThan(0);
    expect(trace.spans[0]!.traceId).toBe(trace.id);
    expect(file.endsWith("s1.jsonl")).toBe(true);
  });

  it("throws with the status and body when the server refuses the payload", async () => {
    const url = await startStub();
    respond = () => ({ status: 400, body: '{"error":"invalid_trace","message":"spans[1].kind"}' });
    await expect(
      postTrace(url, {
        id: "trace-1",
        name: "t",
        startedAt: 0,
        source: { harness: "unknown" } as Trace["source"],
        spans: [],
        links: [],
        issues: [],
        totals: {} as Trace["totals"],
      }),
    ).rejects.toThrow(/400[\s\S]*invalid_trace/);
  });
});

describe("scan", () => {
  it("publishes every transcript under a projects root", async () => {
    const url = await startStub();
    await writeSession("-home-dev-code-demo", "s1.jsonl", transcript("p1", "one", "sess-1"));
    await writeSession("-home-dev-code-demo", "s2.jsonl", transcript("p2", "two", "sess-2"));
    await writeSession("-home-dev-other", "s3.jsonl", transcript("p3", "three", "sess-3"));

    const state = freshState();
    const summary = await scan(root, state, { root, url });
    expect(summary.files).toHaveLength(3);
    expect(received).toHaveLength(3);
    expect(new Set(received.map((trace) => trace.id)).size).toBe(3);
  });

  it("does not re-post an unchanged file, and re-posts on append", async () => {
    const url = await startStub();
    const file = await writeSession("-home-dev-code-demo", "s1.jsonl", transcript("p1", "one"));
    const state = freshState();

    await scan(root, state, { root, url });
    await scan(root, state, { root, url });
    expect(received).toHaveLength(1);

    const { readFile } = await import("node:fs/promises");
    const existing = await readFile(file, "utf8");
    await writeFile(
      file,
      existing +
        JSON.stringify({
          type: "user",
          uuid: "u9",
          parentUuid: "p1-msg",
          timestamp: "2026-01-01T00:00:09.000Z",
          sessionId: "sess-1",
          cwd: "/home/dev/code/demo",
          promptId: "p2",
          message: { role: "user", content: "and another thing" },
        }) +
        "\n",
      "utf8",
    );
    await scan(root, state, { root, url });
    expect(received).toHaveLength(2);
    // Same trace id both times: the viewer updates the run, it does not duplicate it.
    expect(received[1]!.id).toBe(received[0]!.id);
    expect(received[1]!.spans.length).toBeGreaterThanOrEqual(received[0]!.spans.length);
  });

  it("keeps going when one post fails and counts the error", async () => {
    const url = await startStub();
    await writeSession("-home-dev-code-demo", "s1.jsonl", transcript("p1", "one", "sess-1"));
    await writeSession("-home-dev-code-demo", "s2.jsonl", transcript("p2", "two", "sess-2"));
    respond = () => ({ status: 500, body: '{"error":"boom"}' });
    const state = freshState();
    const summary = await scan(root, state, { root, url });
    expect(summary.published).toBe(0);
    expect(summary.errors).toBe(2);
  });

  it("honours --limit by taking the newest files", async () => {
    const url = await startStub();
    await writeSession("-p", "old.jsonl", transcript("p1", "old", "sess-old"), 60_000);
    await writeSession("-p", "new.jsonl", transcript("p2", "new", "sess-new"));
    const state = freshState();
    const summary = await scan(root, state, { root, url, limit: 1 });
    expect(summary.files).toHaveLength(1);
    expect(summary.files[0]!.endsWith("new.jsonl")).toBe(true);
  });

  it("honours --since by skipping files older than the window", async () => {
    const url = await startStub();
    await writeSession("-p", "old.jsonl", transcript("p1", "old"), 3_600_000);
    await writeSession("-p", "new.jsonl", transcript("p2", "new"));
    const state = freshState();
    await scan(root, state, { root, url, sinceMs: 60_000 });
    expect(received).toHaveLength(1);
  });
});

describe("resolveFiles", () => {
  it("accepts a projects root, a project directory, or one file", async () => {
    const file = await writeSession("-home-dev-code-demo", "s1.jsonl", transcript("p1", "one"));
    expect(await resolveFiles(root)).toHaveLength(1);
    expect(await resolveFiles(join(root, "-home-dev-code-demo"))).toHaveLength(1);
    expect(await resolveFiles(file)).toEqual([file]);
  });

  it("returns nothing for a path that is neither", async () => {
    expect(await resolveFiles(join(root, "missing"))).toEqual([]);
  });
});

describe("watch", () => {
  it("publishes on the interval and stops on abort", async () => {
    const url = await startStub();
    await writeSession("-p", "s1.jsonl", transcript("p1", "one"));
    const abort = new AbortController();
    const passes: Array<{ published: number; errors: number }> = [];

    const running = watch({
      root,
      url,
      intervalMs: 20,
      signal: abort.signal,
      onPass: (summary) => {
        passes.push(summary);
        // Two passes is enough to prove the loop: the first publishes, the
        // second sees nothing new. Aborting from the callback keeps the test fast.
        if (passes.length === 2) abort.abort();
      },
    });

    const state = await running;
    expect(passes.length).toBe(2);
    expect(passes[0]!.published).toBe(1);
    expect(passes[1]!.published).toBe(0);
    expect(state.errors).toBe(0);
    expect(received).toHaveLength(1);
  });

  it("publishes once and returns when once is set", async () => {
    const url = await startStub();
    await writeSession("-p", "s1.jsonl", transcript("p1", "one"));
    let passes = 0;
    const state = await watch({
      root,
      url,
      once: true,
      intervalMs: 10,
      onPass: () => {
        passes += 1;
      },
    });
    expect(passes).toBe(1);
    expect(state.published).toBe(1);
  });
});

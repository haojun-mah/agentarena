import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Span } from "@agentarena/schema";
import { startServer, type AgentArenaServer } from "../src/server.js";

let server: AgentArenaServer;
let dataDir: string;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "agentarena-test-"));
  // port 0 lets the OS pick a free port, so tests never collide with a running
  // dev server or with each other.
  server = await startServer({ port: 0, dataDir, host: "127.0.0.1" });
});

afterEach(async () => {
  await server.close();
  await rm(dataDir, { recursive: true, force: true });
});

function span(overrides: Partial<Span> & { id: string }): Span {
  return {
    traceId: "t",
    parentId: null,
    kind: "tool",
    name: overrides.id,
    start: 1000,
    end: 2000,
    status: "ok",
    ...overrides,
  };
}

async function json(path: string, init?: RequestInit): Promise<{ status: number; body: any }> {
  const response = await fetch(`${server.url}${path}`, init);
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // keep the raw text for HTML/static responses
  }
  return { status: response.status, body };
}

/** A second server rooted at a fixture sessions dir; returns its fetch + close. */
async function startServerProbe(sessionsRoot: string) {
  const probeDir = await mkdtemp(join(tmpdir(), "agentarena-probe-"));
  const probe = await startServer({ port: 0, dataDir: probeDir, host: "127.0.0.1", sessionsRoot });
  const get = (async (path: string) => {
    const response = await fetch(`${probe.url}${path}`);
    const text = await response.text();
    let body: any = text;
    try {
      body = JSON.parse(text);
    } catch {
      // raw text is fine
    }
    return { status: response.status, body };
  }) as ((path: string) => Promise<{ status: number; body: any }>) & { close: () => Promise<void> };
  get.close = async () => {
    await probe.close();
    await rm(probeDir, { recursive: true, force: true });
  };
  return get;
}

const post = (path: string, payload: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(payload),
});

describe("health", () => {
  it("reports a data dir and zero live runs", async () => {
    const { status, body } = await json("/api/health");
    expect(status).toBe(200);
    expect(body).toMatchObject({ ok: true, liveRuns: 0, dataDir });
  });
});

describe("live run lifecycle", () => {
  it("ingests spans, persists the run, and serves it back", async () => {
    const started = await json("/api/runs/live/start", post("/api/runs/live/start", { name: "smoke" }));
    expect(started.status).toBe(201);
    const runId: string = started.body.runId;

    const accepted = await json(
      `/api/runs/${runId}/spans`,
      post(`/api/runs/${runId}/spans`, [
        span({ id: "root", kind: "agent", parentId: null, start: 0, end: 3000 }),
        span({ id: "a", parentId: "root", start: 0, end: 1000 }),
      ]),
    );
    expect(accepted.status).toBe(202);
    expect(accepted.body.accepted).toBe(2);

    const finished = await json("/api/runs/live/finish", post("/api/runs/live/finish", { runId }));
    expect(finished.status).toBe(200);

    const loaded = await json(`/api/runs/${runId}`);
    expect(loaded.status).toBe(200);
    expect(loaded.body.trace.spans).toHaveLength(2);
    // Totals must be derived from the spans, not left at the empty default the
    // live run started with.
    expect(loaded.body.trace.totals.spanCount).toBe(2);
    expect(loaded.body.trace.totals.busyMs).toBe(1000);

    const health = await json("/api/health");
    expect(health.body.liveRuns).toBe(0);
  });

  it("accepts a single span object as well as an array", async () => {
    const { body } = await json("/api/runs/live/start", post("/api/runs/live/start", { name: "single" }));
    const accepted = await json(`/api/runs/${body.runId}/spans`, post("/api/runs/live/start", span({ id: "x" })));
    expect(accepted.body.accepted).toBe(1);
  });

  it("rejects spans for unknown runs", async () => {
    const response = await json("/api/runs/nope/spans", post("/api/runs/nope/spans", span({ id: "x" })));
    expect(response.status).toBe(404);
    expect(response.body.error).toBe("live_run_not_found");
  });

  it("returns 404 when finishing an unknown run", async () => {
    const response = await json("/api/runs/live/finish", post("/api/runs/live/finish", { runId: "ghost" }));
    expect(response.status).toBe(404);
  });
});

describe("runs store", () => {
  it("lists saved runs newest first", async () => {
    await json("/api/runs", post("/api/runs", { id: "older", name: "older", spans: [span({ id: "a" })] }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await json("/api/runs", post("/api/runs", { id: "newer", name: "newer", spans: [span({ id: "b" })] }));

    const { body } = await json("/api/runs");
    expect(body.runs).toHaveLength(2);
    expect(body.runs[0].id).toBe("newer");
  });

  it("deletes a run", async () => {
    await json("/api/runs", post("/api/runs", { id: "gone", name: "gone", spans: [span({ id: "a" })] }));
    const deleted = await json("/api/runs/gone", { method: "DELETE" });
    expect(deleted.body.deleted).toBe("gone");
    const missing = await json("/api/runs/gone");
    expect(missing.status).toBe(404);
  });

  it("405s / falls through on an unsupported method", async () => {
    const response = await json("/api/runs", { method: "PUT" });
    expect(response.status).toBeGreaterThanOrEqual(404);
  });
});

describe("session loading", () => {
  it("parses a pi session file into a trace", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agentarena-sessions-"));
    const file = join(dir, "session.jsonl");
    const lines = [
      { type: "session_info", id: "h", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/tmp/proj", version: 3 },
      {
        type: "message",
        id: "u",
        parentId: "h",
        timestamp: "2026-01-01T00:00:01.000Z",
        message: { role: "user", timestamp: Date.parse("2026-01-01T00:00:01.000Z"), content: "hi" },
      },
      {
        type: "message",
        id: "a",
        parentId: "u",
        timestamp: "2026-01-01T00:00:04.000Z",
        message: {
          role: "assistant",
          timestamp: Date.parse("2026-01-01T00:00:01.000Z"),
          stopReason: "stop",
          model: "test-model",
          content: [{ type: "text", text: "hello" }],
        },
      },
    ];
    await writeFile(file, lines.map((line) => JSON.stringify(line)).join("\n"));

    const { status, body } = await json("/api/sessions/load", post("/api/sessions/load", { file }));
    expect(status).toBe(200);
    expect(body.trace.spans.length).toBeGreaterThan(1);
    const llm = body.trace.spans.find((s: Span) => s.kind === "llm");
    expect(llm).toBeTruthy();
    // 3s of real latency, recovered from the parent's completion timestamp.
    expect(llm.end - llm.start).toBe(3000);

    await rm(dir, { recursive: true, force: true });
  });

  it("404s for a missing session file", async () => {
    const response = await json("/api/sessions/load", post("/api/sessions/load", { file: "/nope/nothing.jsonl" }));
    expect(response.status).toBe(404);
  });

  it("says when a cwd filter matched nothing, rather than a neighbouring session", async () => {
    // Regression guard: /api/sessions/newest used to answer with the globally
    // newest session whenever no file matched ?cwd=, so the viewer's "open this
    // directory's latest run" quietly opened another project's trace.
    const root = await mkdtemp(join(tmpdir(), "agentarena-sessions-"));
    const dir = join(root, "--projects-other--");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "other.jsonl"),
      `${JSON.stringify({ type: "session", version: 3, id: "x", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/projects/other" })}\n`,
      "utf8",
    );

    const newest = await startServerProbe(root);
    try {
      const miss = await newest("/api/sessions/newest?cwd=/projects/wanted");
      expect(miss.status).toBe(200);
      expect(miss.body.file).toBeNull();
      expect(miss.body.matched).toBe(false);

      const hit = await newest("/api/sessions/newest?cwd=/projects/other");
      expect(hit.body.file).toMatch(/other\.jsonl$/);
      expect(hit.body.matched).toBe(true);

      // No filter at all still means "newest anywhere", unchanged.
      const unfiltered = await newest("/api/sessions/newest");
      expect(unfiltered.body.file).toMatch(/other\.jsonl$/);
      expect(unfiltered.body.matched).toBeUndefined();
    } finally {
      await newest.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("lists the cwd each session header recorded, not the decoded directory name", async () => {
    // The project directory name is a lossy encoding (it maps `-` in a real path
    // to the same `-` it uses for `/`), so the sidebar used to label a project
    // with a path that never existed. /api/sessions now carries the header cwd.
    const root = await mkdtemp(join(tmpdir(), "agentarena-sessions-"));
    const dir = join(root, "--home-u-small-fish--");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "a.jsonl"),
      `${JSON.stringify({ type: "session", version: 3, id: "x", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/home/u/small-fish" })}\n`,
      "utf8",
    );

    const get = await startServerProbe(root);
    try {
      const { status, body } = await get("/api/sessions");
      expect(status).toBe(200);
      expect(body.sessions).toHaveLength(1);
      expect(body.sessions[0].cwd).toBe("/home/u/small-fish");
      expect(body.sessions[0].cwdGuess).toBe("/home/u/small/fish");
    } finally {
      await get.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("static viewer", () => {
  it("serves /api/health even when no viewer is configured", async () => {
    const response = await json("/api/health");
    expect(response.status).toBe(200);
  });
});

describe("client faults are 4xx, not 500", () => {
  it("rejects a body that is not JSON with 400 invalid_json", async () => {
    // Regression guard: JSON.parse used to throw straight out of readJson into
    // the top-level catch, so a typo in a POST body answered
    // 500 {"error":"internal"} -- "the server is broken" for a request the
    // client can fix, and the thing a viewer retries forever.
    const response = await fetch(`${server.url}/api/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    const body = (await response.json()) as { error: string; message?: string };
    expect(response.status).toBe(400);
    expect(body.error).toBe("invalid_json");
    // The detail is kept: it names the parse position, which is what a client
    // author needs to fix the payload.
    expect(body.message).toContain("not valid JSON");
  });

  it("still saves a well-formed run after rejecting a broken one", async () => {
    // The 400 path must not wedge the handler or leave state behind.
    await fetch(`${server.url}/api/runs`, { method: "POST", body: "{" });
    const saved = await json("/api/runs", post("/api/runs", { id: "ok", name: "ok", spans: [span({ id: "a" })] }));
    expect(saved.status).toBe(201);
    expect(saved.body.id).toBe("ok");
  });

  it("answers 404 when deleting a run that does not exist", async () => {
    // Regression guard: rm(..., {force: true}) swallows a missing file, so a
    // DELETE for a run that was never saved answered 200 {deleted} -- a viewer
    // would drop a row it still had, and a client could not tell the two apart.
    const first = await json("/api/runs/never-saved", { method: "DELETE" });
    expect(first.status).toBe(404);
    expect(first.body.error).toBe("run_not_found");
    // Deleting twice must not start succeeding on the second call either.
    const second = await json("/api/runs/never-saved", { method: "DELETE" });
    expect(second.status).toBe(404);
  });

  it("answers 200 exactly once for a run that exists", async () => {
    await json("/api/runs", post("/api/runs", { id: "twice", name: "twice", spans: [span({ id: "a" })] }));
    const first = await json("/api/runs/twice", { method: "DELETE" });
    expect(first.status).toBe(200);
    expect(first.body.deleted).toBe("twice");
    const second = await json("/api/runs/twice", { method: "DELETE" });
    expect(second.status).toBe(404);
  });
});

describe("ingest accepts only ids it can serve back", () => {
  it("answers 400 when the trace has no id, instead of 500", async () => {
    const response = await json("/api/runs", post("/api/runs", { name: "no id", spans: [] }));
    expect(response.status).toBe(400);
    expect(response.body.error).toBe("invalid_trace");
    expect(String(response.body.message)).toContain("id");
  });

  it("answers 400 for a non-string id, instead of 500", async () => {
    const response = await json("/api/runs", post("/api/runs", { id: 42, name: "numeric", spans: [] }));
    expect(response.status).toBe(400);
    expect(response.body.error).toBe("invalid_trace");
  });

  it("refuses an id that would be rewritten on the way to disk", async () => {
    // safeName("a/b") is "a_b", so storing this id and answering {"id":"a/b"}
    // makes two different runs share one file, and the first one vanishes.
    const response = await json("/api/runs", post("/api/runs", { id: "a/b", name: "slash", spans: [] }));
    expect(response.status).toBe(400);
    expect(response.body.error).toBe("invalid_trace");
    expect(String(response.body.message)).toContain("a/b");
  });

  it("keeps two runs with different ids apart", async () => {
    const first = await json("/api/runs", post("/api/runs", { id: "keep-1", name: "first", spans: [] }));
    const second = await json("/api/runs", post("/api/runs", { id: "keep-2", name: "second", spans: [] }));
    expect([first.status, second.status]).toEqual([201, 201]);

    const list = await json("/api/runs");
    const names = list.body.runs.map((run: { name: string }) => run.name);
    expect(names).toContain("first");
    expect(names).toContain("second");
  });

  it("answers 400 for malformed percent-encoding in a run id", async () => {
    const response = await json("/api/runs/%E0%A4%A");
    expect(response.status).toBe(400);
    expect(response.body.error).toBe("invalid_id");
  });
});

describe("live span ingest rejects what is not a span", () => {
  it("answers 400 for a batch containing a span with no id", async () => {
    const started = await json("/api/runs/live/start", post("/api/runs/live/start", { name: "bad batch" }));
    const runId = started.body.runId as string;

    const response = await json(
      `/api/runs/${runId}/spans`,
      post(`/api/runs/${runId}/spans`, [
        span({ id: "fine" }),
        { traceId: "t", kind: "tool", name: "no id", start: 1, end: 2, status: "ok" },
      ]),
    );
    expect(response.status).toBe(400);
    expect(response.body.error).toBe("invalid_span");
    // The message has to locate the offending item: a batch is all-or-nothing,
    // so "index 1" is the difference between a fixable report and a shrug.
    expect(String(response.body.message)).toContain("index 1");
    expect(String(response.body.message)).toContain("id");
  });

  it("stores nothing when any span in the batch is rejected", async () => {
    const started = await json("/api/runs/live/start", post("/api/runs/live/start", { name: "atomic" }));
    const runId = started.body.runId as string;

    await json(
      `/api/runs/${runId}/spans`,
      post(`/api/runs/${runId}/spans`, [span({ id: "good-one" }), null]),
    );

    // A live run only reaches disk at finish, so closing it is how the stored
    // state becomes observable at all.
    await json("/api/runs/live/finish", post("/api/runs/live/finish", { runId }));
    const state = await json(`/api/runs/${runId}`);
    expect(state.status).toBe(200);
    expect(state.body.trace.spans).toHaveLength(0);
  });

  it("answers 400 for a kind or status outside the declared unions", async () => {
    const started = await json("/api/runs/live/start", post("/api/runs/live/start", { name: "unions" }));
    const runId = started.body.runId as string;

    const badKind = await json(
      `/api/runs/${runId}/spans`,
      post(`/api/runs/${runId}/spans`, [span({ id: "k", kind: "telepathy" as never })]),
    );
    expect(badKind.status).toBe(400);
    expect(String(badKind.body.message)).toContain("kind");

    const badStatus = await json(
      `/api/runs/${runId}/spans`,
      post(`/api/runs/${runId}/spans`, [span({ id: "s", status: "exploded" as never })]),
    );
    expect(badStatus.status).toBe(400);
    expect(String(badStatus.body.message)).toContain("status");
  });

  it("still accepts a well-formed batch", async () => {
    const started = await json("/api/runs/live/start", post("/api/runs/live/start", { name: "good" }));
    const runId = started.body.runId as string;

    const accepted = await json(
      `/api/runs/${runId}/spans`,
      post(`/api/runs/${runId}/spans`, [span({ id: "a" }), span({ id: "b", parentId: "a" })]),
    );
    expect(accepted.status).toBe(202);
    expect(accepted.body.accepted).toBe(2);
  });
});

describe("a stored run that cannot be read back", () => {
  /** A run object good enough for POST /api/runs, which only checks shape. */
  function trace(id: string) {
    return {
      id,
      name: `run ${id}`,
      startedAt: 1000,
      endedAt: 2000,
      source: { harness: "test" },
      spans: [],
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
  }

  it("answers 500 for a truncated file instead of 404 run_not_found", async () => {
    // What a crash between write and rename leaves behind: the run was listed,
    // so a 404 here points the operator at their URL instead of the bad file.
    await mkdir(join(dataDir, "runs"), { recursive: true });
    await writeFile(join(dataDir, "runs", "broken.json"), '{"id":"broken","name":"brok', "utf8");

    const { status, body } = await json("/api/runs/broken");
    expect(status).toBe(500);
    expect(body.error).toBe("run_unreadable");
    expect(String(body.message)).toContain("broken.json");
  });

  it("still answers 404 for a run that was never written", async () => {
    const { status, body } = await json("/api/runs/never-existed");
    expect(status).toBe(404);
    expect(body.error).toBe("run_not_found");
  });

  it("lists the runs it can read and names the ones it cannot", async () => {
    await json("/api/runs", post("/api/runs", trace("readable")));
    await writeFile(join(dataDir, "runs", "broken.json"), '{"id":"broken"', "utf8");

    const { status, body } = await json("/api/runs");
    expect(status).toBe(200);
    expect(body.runs.map((r: { id: string }) => r.id)).toEqual(["readable"]);
    // Silently dropping the file is how a run disappears from the sidebar with
    // no explanation: the file is there, the list is shorter, nothing says why.
    expect(body.unreadable).toHaveLength(1);
    expect(body.unreadable[0].file).toBe("broken.json");
    expect(String(body.unreadable[0].message)).toContain("broken.json");
  });

  it("omits the unreadable field entirely when every run reads back", async () => {
    await json("/api/runs", post("/api/runs", trace("fine")));
    const { body } = await json("/api/runs");
    expect(body.runs.map((r: { id: string }) => r.id)).toEqual(["fine"]);
    expect(body).not.toHaveProperty("unreadable");
  });

  it("answers 404 on delete of a run that is not there, and removes one that is", async () => {
    const missing = await json("/api/runs/ghost", { method: "DELETE" });
    expect(missing.status).toBe(404);

    await json("/api/runs", post("/api/runs", trace("doomed")));
    const deleted = await json("/api/runs/doomed", { method: "DELETE" });
    expect(deleted.status).toBe(200);
    expect((await json("/api/runs/doomed")).status).toBe(404);
  });
});

describe("a stored run is served as a trace the viewer can draw", () => {
  /**
   * `POST /api/runs` checked the spans array and the id and stored the body as
   * given, and `listRuns`/`GET` served the file's fields as if they satisfied
   * `Trace`. A capture with no `totals` reached the sidebar as `undefined`, the
   * first render threw `Cannot read properties of undefined (reading
   * 'durationMs')`, and with no error boundary the whole viewer unmounted: 31
   * bytes of body text, every run's row gone, from one file. Serving the same
   * run threw `reading 'harness'` on `trace.source` one render later.
   *
   * The repair itself is `readableTrace` in @agentarena/schema, tested field by
   * field in packages/schema/test/tree.test.ts. What these tests pin is that the
   * server actually routes both endpoints through it — the wiring is the half
   * that was missing, and no unit test of the helper can prove it.
   */
  const full = (id: string) => ({
    id,
    name: `run ${id}`,
    startedAt: 1000,
    endedAt: 2000,
    source: { harness: "arena" },
    spans: [] as unknown[],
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
      durationMs: 1000,
      busyMs: 0,
    },
  });
  const put = (body: Record<string, unknown>): RequestInit => post("/api/runs", body);

  it("lists totals for a stored run that had none", async () => {
    const { totals, ...withoutTotals } = full("nototals");
    const accepted = await json("/api/runs", put(withoutTotals));
    expect(accepted.status).toBe(201);

    const { body } = await json("/api/runs");
    const run = body.runs.find((r: { id: string }) => r.id === "nototals");
    // Every field the sidebar formats must be a finite number: one `undefined`
    // in this object unmounts the app, so a shape assertion is not enough.
    for (const [key, value] of Object.entries(run.totals)) {
      expect(Number.isFinite(value), `${key} is ${String(value)}`).toBe(true);
    }
    expect(run.totals.spanCount).toBe(0);
  });

  it("lists totals for a run whose stored totals are null or partial", async () => {
    await json("/api/runs", put({ ...full("nulltotals"), totals: null }));
    await json("/api/runs", put({ ...full("partialtotals"), totals: { spanCount: 7 } }));
    await json(
      "/api/runs",
      put({
        ...full("realtotals"),
        totals: undefined,
        spans: [
          { id: "a", traceId: "realtotals", parentId: null, kind: "tool", name: "a", start: 0, end: 4200, status: "ok" },
        ],
      }),
    );

    const { body } = await json("/api/runs");
    const byId = new Map<string, any>(body.runs.map((r: any) => [r.id, r]));
    expect(byId.get("nulltotals")?.totals.durationMs).toBe(1000);
    // The one number a partial file did carry is kept, not overwritten by the
    // derived one: the file is still the record.
    expect(byId.get("partialtotals")?.totals.spanCount).toBe(7);
    // And a derived total is the trace's own, not a constant: 4200 ms of tool
    // time is visible here, where the file said nothing.
    expect(byId.get("realtotals")?.totals.spanCount).toBe(1);
    expect(byId.get("realtotals")?.totals.toolCalls).toBe(1);
    expect(byId.get("realtotals")?.totals.durationMs).toBe(4200);
  });

  it("serves totals for a stored run that had none, so opening it cannot throw", async () => {
    const { totals, ...withoutTotals } = full("openme");
    await json("/api/runs", put(withoutTotals));
    const { status, body } = await json("/api/runs/openme");
    expect(status).toBe(200);
    // TopBar reads six of these on the first render of a trace.
    expect(body.trace.totals).toMatchObject({ spanCount: 0, llmCalls: 0, totalTokens: 0, cost: 0 });
    expect(Number.isFinite(body.trace.totals.durationMs)).toBe(true);
  });

  it("serves a source the top bar can print for a run that stored none", async () => {
    // The next dereference after the sidebar's totals, and the second field that
    // blanked the page.
    const { source, ...withoutSource } = full("nosource");
    await json("/api/runs", put(withoutSource));
    const { body } = await json("/api/runs/nosource");
    expect(body.trace.source.harness).toBe("unknown");
  });

  it("carries an unfamiliar harness name through the store and back", async () => {
    // The field that says which harness wrote a trace is the last one that
    // should need a server release to use: `claude-trace` posts "claude-code",
    // and this used to be the one value the pipeline would not carry — the node
    // server kept it, `GET /api/runs` listed it, but the Rust server refused the
    // same payload with 400, so the two disagreed about which traces exist.
    const body = { ...full("thirdparty"), source: { harness: "claude-code" } };
    expect((await json("/api/runs", put(body))).status).toBe(201);

    const listed = await json("/api/runs");
    const run = listed.body.runs.find((r: { id: string }) => r.id === "thirdparty");
    expect(run.harness).toBe("claude-code");

    const detail = await json("/api/runs/thirdparty");
    expect(detail.body.trace.source.harness).toBe("claude-code");
    expect(detail.body.trace.issues).toEqual([]);
  });

  it("stores a trace whose harness is not a usable label, as unknown", async () => {
    // A bad label must not cost a session its spans; nothing else about the
    // trace is repaired just because this field was.
    const body = { ...full("badlabel"), source: { harness: "two words", file: "/tmp/a.jsonl" } };
    expect((await json("/api/runs", put(body))).status).toBe(201);

    const detail = await json("/api/runs/badlabel");
    expect(detail.body.trace.source.harness).toBe("unknown");
    expect(detail.body.trace.source.file).toBe("/tmp/a.jsonl");
  });

  it("names what it had to repair instead of silently cleaning the trace", async () => {
    // A file that stored no totals is a fact about the producer. Serving a
    // repaired trace is right; hiding the repair is not, because the operator's
    // next question is why the numbers they are looking at were derived.
    const { totals, ...withoutTotals } = full("repaired");
    await json("/api/runs", put(withoutTotals));
    const { body } = await json("/api/runs/repaired");
    expect(body.repairs).toEqual([expect.objectContaining({ field: "totals" })]);
  });

  it("reports no repairs for a complete run", async () => {
    await json("/api/runs", put(full("clean")));
    const { body } = await json("/api/runs/clean");
    // Absent, not an empty list: a viewer must not have to tell "nothing to
    // repair" from "the field exists but is empty".
    expect(body).not.toHaveProperty("repairs");
    expect(body.trace).toMatchObject({ id: "clean", name: "run clean", startedAt: 1000 });
  });

  it("still stores what it was given, comments and all", async () => {
    // Repairing on the way out must not become rewriting the file: what the
    // agent sent is the record, and a derived total in the file would look like
    // the producer's own measurement forever after.
    const { totals, ...withoutTotals } = full("verbatim");
    await json("/api/runs", put({ ...withoutTotals, note: "kept", totals: null }));
    const raw = JSON.parse(await readFile(join(dataDir, "runs", "verbatim.json"), "utf8"));
    expect(raw.note).toBe("kept");
    expect(raw.totals).toBeNull();
    const listed = await json("/api/runs");
    expect(Number.isFinite(listed.body.runs.find((r: { id: string }) => r.id === "verbatim").totals.durationMs)).toBe(
      true,
    );
  });
});

describe("saving a run is atomic", () => {
  it("leaves no temporary file behind and stores exactly one file per run", async () => {
    // Write a live run and finish it: the write path used by the arena itself.
    const started = await json("/api/runs/live/start", post("/api/runs/live/start", { name: "atomic" }));
    const runId = started.body.runId as string;
    await json(`/api/runs/${runId}/spans`, post(`/api/runs/${runId}/spans`, [span({ id: "s" })]));
    const finished = await json("/api/runs/live/finish", post("/api/runs/live/finish", { runId }));
    expect(finished.status).toBe(200);

    const files = await readdir(join(dataDir, "runs"));
    // A `.name.json.<pid>.<ts>.tmp` left in the directory is a write that did
    // not complete, and it would be listed as a run by anything reading *.json.
    expect(files.filter((f) => f.endsWith(".tmp"))).toEqual([]);
    expect(files).toEqual([`${finished.body.id}.json`]);
  });

  it("never exposes a partially written run: the file is complete when it appears", async () => {
    const started = await json("/api/runs/live/start", post("/api/runs/live/start", { name: "atomic2" }));
    const runId = started.body.runId as string;
    for (let i = 0; i < 20; i++) {
      await json(`/api/runs/${runId}/spans`, post(`/api/runs/${runId}/spans`, [span({ id: `s${i}` })]));
    }
    const finished = await json("/api/runs/live/finish", post("/api/runs/live/finish", { runId }));
    const traceId = finished.body.id as string;

    // Read the file directly, bypassing the server: whatever is on disk under
    // the real name must parse, which is the property the temp+rename buys.
    const raw = await readFile(join(dataDir, "runs", `${traceId}.json`), "utf8");
    expect(() => JSON.parse(raw)).not.toThrow();
    expect(JSON.parse(raw).spans).toHaveLength(20);
  });
});

describe("deleting a run reports why it failed", () => {
  /**
   * A run file that exists but cannot be unlinked.
   *
   * `unlink` needs write permission on the *directory*, not the file, so making
   * runs/ read-only is how a delete fails while the file is still right there.
   * deleteRun used to swallow every error into `false`, so this answered 404
   * run_not_found -- the viewer dropped the row while the file stayed on disk,
   * and an operator had no way to learn that the delete had failed. GET on the
   * same id already splits missing from unreadable; DELETE now does too.
   */
  async function withReadOnlyRuns<T>(body: () => Promise<T>): Promise<T> {
    const runs = join(dataDir, "runs");
    await chmod(runs, 0o555);
    try {
      return await body();
    } finally {
      await chmod(runs, 0o755);
    }
  }

  // Root bypasses the permission bits, so a read-only directory removes nothing
  // and the fixture would assert on a state it cannot create. Skip there rather
  // than pass trivially or fail for the wrong reason; CI runs as a normal user.
  const needsPermissionChecks = process.getuid?.() !== 0;

  it.skipIf(!needsPermissionChecks)("answers 500 run_delete_failed when the file exists but cannot be removed", async () => {
    await json("/api/runs", post("/api/runs", { id: "locked", name: "locked", spans: [span({ id: "a" })] }));

    const failed = await withReadOnlyRuns(() => json("/api/runs/locked", { method: "DELETE" }));

    expect(failed.status).toBe(500);
    expect(failed.body.error).toBe("run_delete_failed");
    expect(failed.body.id).toBe("locked");
    expect(String(failed.body.message)).toContain("locked.json");
  });

  it.skipIf(!needsPermissionChecks)("leaves a run readable when its delete failed, and says the delete failed", async () => {
    // The point of the 500: the caller must be able to trust that a 5xx delete
    // removed nothing, and that a 404 means the file is genuinely gone. A
    // correct-looking 404 here is exactly what let the viewer drop a live row.
    await json("/api/runs", post("/api/runs", { id: "kept", name: "kept", spans: [span({ id: "a" })] }));

    const failed = await withReadOnlyRuns(() => json("/api/runs/kept", { method: "DELETE" }));
    expect(failed.status).toBe(500);

    const still = await json("/api/runs/kept");
    expect(still.status).toBe(200);
    expect(still.body.trace.id).toBe("kept");
  });

  it("still answers 404 for an absent run, even when the directory would refuse a delete", async () => {
    // ENOENT must stay "missing" rather than becoming a delete failure: a
    // read-only data dir is a real state (a mounted volume), and every absent
    // id would otherwise answer 500.
    const missing = await withReadOnlyRuns(() => json("/api/runs/never-there", { method: "DELETE" }));
    expect(missing.status).toBe(404);
    expect(missing.body.error).toBe("run_not_found");
  });
});

describe("live span close patches", () => {
  it("merges a close patch into the span instead of replacing it", async () => {
    // `RunSink.close(id, patch)` posts `{id, end, status}` -- three fields, no
    // kind/name/start. Storing that as a whole span blanked the span; a field
    // check then rejected it. Both endings lost the close.
    const started = await json("/api/runs/live/start", post("/api/runs/live/start", { name: "patched" }));
    const runId: string = started.body.runId;
    const opened = span({ id: "llm-1", kind: "llm", name: "gpt", start: 1000, end: 1000, status: "running" });
    opened.end = null;
    await json(`/api/runs/${runId}/spans`, post(`/api/runs/${runId}/spans`, opened));
    const patched = await json(
      `/api/runs/${runId}/spans`,
      post(`/api/runs/${runId}/spans`, { id: "llm-1", end: 2500, status: "ok" }),
    );
    expect(patched.status).toBe(202);
    expect(patched.body.accepted).toBe(1);
    await json("/api/runs/live/finish", post("/api/runs/live/finish", { runId }));

    const loaded = await json(`/api/runs/${runId}`);
    const saved = loaded.body.trace.spans;
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ id: "llm-1", kind: "llm", name: "gpt", start: 1000, end: 2500, status: "ok" });
    expect(loaded.body.trace.totals.llmCalls).toBe(1);
    expect(loaded.body.trace.totals.busyMs).toBe(1500);
    expect(loaded.body.trace.issues).toEqual([]);
  });

  it("still rejects a patch that names no known span and is not a span", async () => {
    const started = await json("/api/runs/live/start", post("/api/runs/live/start", { name: "bad" }));
    const runId: string = started.body.runId;
    const response = await json(
      `/api/runs/${runId}/spans`,
      post(`/api/runs/${runId}/spans`, { id: "ghost", end: 9, status: "ok" }),
    );
    expect(response.status).toBe(400);
    expect(response.body.error).toBe("invalid_span");
    expect(response.body.message).toContain("ghost");
  });
});

describe("runs stored without derived totals", () => {
  it("lists a thin trace with recomputed totals instead of undefined", async () => {
    // `POST /api/runs` accepts any object with a spans array, so a trace from
    // another harness arrives without `totals`. The sidebar reads
    // `run.totals.durationMs` straight off the list, which crashed on
    // undefined; skipping the run was the other wrong answer.
    const thin = {
      id: "thin-1",
      name: "thin",
      startedAt: 1000,
      spans: [span({ id: "s1", start: 1000, end: 1500, kind: "tool" })],
    };
    const created = await fetch(`${server.url}/api/runs`, post("/api/runs", thin));
    expect(created.status).toBe(201);
    const listed = await json("/api/runs");
    const run = (listed.body.runs as any[]).find((item) => item.id === "thin-1");
    expect(run).toBeDefined();
    expect(run.totals.spanCount).toBe(1);
    expect(run.totals.toolCalls).toBe(1);
    expect(run.totals.durationMs).toBe(500);
  });
});

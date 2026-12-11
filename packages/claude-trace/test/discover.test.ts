import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decodeProjectDir,
  followTranscript,
  listTranscripts,
  loadTranscriptTrace,
  readChunk,
} from "../src/discover.js";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "agentarena-claude-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** One real-shaped line: enough to be a record, not enough to be a test. */
function line(uuid: string, parent: string | null, at: string): string {
  return JSON.stringify({
    type: "user",
    uuid,
    parentUuid: parent,
    timestamp: at,
    sessionId: "s1",
    cwd: "/home/dev/code/demo",
    message: { role: "user", content: "hi" },
  });
}

async function writeSession(project: string, name: string, lines: string[], ageMs = 0): Promise<string> {
  const dir = join(root, project);
  await mkdir(dir, { recursive: true });
  const file = join(dir, name);
  await writeFile(file, lines.join("\n") + (lines.length > 0 ? "\n" : ""), "utf8");
  if (ageMs > 0) {
    const when = new Date(Date.now() - ageMs);
    const { utimes } = await import("node:fs/promises");
    await utimes(file, when, when);
  }
  return file;
}

describe("listTranscripts", () => {
  it("lists two levels down and ignores subagent and memory directories", async () => {
    await writeSession("-home-dev-code-demo", "s1.jsonl", [line("u1", null, "2026-01-01T00:00:00.000Z")]);
    await writeSession("-home-dev-code-demo", "s2.jsonl", [line("u1", null, "2026-01-01T00:00:00.000Z")]);
    await writeSession("-home-dev-code-demo/s1", "agent-1.jsonl", [line("a1", null, "2026-01-01T00:00:00.000Z")]);
    await writeSession("-home-dev-code-demo/memory", "notes.md", ["# notes"]);
    await writeSession("-home-dev-other", "s3.jsonl", [line("u1", null, "2026-01-01T00:00:00.000Z")]);

    const files = await listTranscripts(root);
    // `s1/` and `memory/` are one level deeper than the transcripts, which is
    // exactly what keeps a subagent's records out of its parent's trace.
    expect(files.map((info) => info.sessionId).sort()).toEqual(["s1", "s2", "s3"]);
    expect(files.every((info) => info.file.endsWith(".jsonl"))).toBe(true);
  });

  it("orders newest first, so --limit keeps the live sessions", async () => {
    await writeSession("-home-dev-code-demo", "old.jsonl", [line("u1", null, "2026-01-01T00:00:00.000Z")], 60_000);
    await writeSession("-home-dev-code-demo", "new.jsonl", [line("u1", null, "2026-01-01T00:00:00.000Z")]);
    const files = await listTranscripts(root);
    expect(files[0]!.sessionId).toBe("new");
  });

  it("returns nothing for a root that does not exist", async () => {
    expect(await listTranscripts(join(root, "nope"))).toEqual([]);
  });

  it("decodes a project directory for display only", () => {
    expect(decodeProjectDir("-home-dev-code-demo")).toBe("/home/dev/code/demo");
    // Lossy: a hyphen in a real path name becomes a separator. This is why the
    // decoder is documented as display-only and the records' own `cwd` wins.
    expect(decodeProjectDir("-home-dev-code-my-demo")).toBe("/home/dev/code/my/demo");
  });
});

describe("readChunk", () => {
  it("returns whole lines only and holds a torn tail back", async () => {
    const file = await writeSession("-p", "s.jsonl", []);
    await writeFile(file, line("u1", null, "2026-01-01T00:00:00.000Z") + "\n" + '{"type":"assis', "utf8");

    const first = await readChunk(file, 0);
    expect(first.text.endsWith("\n")).toBe(true);
    expect(first.text.includes('{"type":"assis')).toBe(false);
    expect(first.pendingBytes).toBeGreaterThan(0);

    // The write completes; the next read picks the line up from the offset.
    await writeFile(
      file,
      line("u1", null, "2026-01-01T00:00:00.000Z") + "\n" + line("u2", "u1", "2026-01-01T00:00:01.000Z") + "\n",
      "utf8",
    );
    const second = await readChunk(file, first.offset);
    expect(second.text.trim().split("\n")).toHaveLength(1);
    expect(second.pendingBytes).toBe(0);
    expect((await stat(file)).size).toBe(second.offset);
  });

  it("advances by bytes, not characters, so a multi-byte line is not re-read", async () => {
    const file = await writeSession("-p", "s.jsonl", []);
    const multibyte = JSON.stringify({
      type: "user",
      uuid: "u1",
      timestamp: "2026-01-01T00:00:00.000Z",
      message: { role: "user", content: "日本語のプロンプト — em dash" },
    });
    await writeFile(file, multibyte + "\n", "utf8");
    const chunk = await readChunk(file, 0);
    expect(chunk.text).toBe(multibyte + "\n");
    expect(chunk.offset).toBe(Buffer.byteLength(multibyte + "\n", "utf8"));
    // The offset is exactly EOF, so a second read has nothing to do — the
    // failure mode a character-based offset has is re-reading a line forever.
    expect((await stat(file)).size).toBe(chunk.offset);
    expect((await readChunk(file, chunk.offset)).text).toBe("");
  });

  it("reads a file with no trailing newline as nothing, not as a broken record", async () => {
    const file = await writeSession("-p", "s.jsonl", []);
    await writeFile(file, line("u1", null, "2026-01-01T00:00:00.000Z"), "utf8");
    const chunk = await readChunk(file, 0);
    expect(chunk.text).toBe("");
  });
});

describe("followTranscript", () => {
  it("parses only what was appended and keeps line numbers across polls", async () => {
    const file = await writeSession("-p", "s.jsonl", [line("u1", null, "2026-01-01T00:00:00.000Z")]);
    const follower = followTranscript(file);
    expect(await follower.poll()).toBe(1);
    expect(await follower.poll()).toBe(0);

    const before = (await stat(file)).size;
    const existing = await readFile(file, "utf8");
    await writeFile(
      file,
      existing + line("u2", "u1", "2026-01-01T00:00:01.000Z") + "\n" + "not json\n",
      "utf8",
    );
    expect(await follower.poll()).toBe(1);
    expect(follower.records).toHaveLength(2);
    expect(follower.badLines).toHaveLength(1);
    // Line 3 is the unparseable one in the file, and the issue must name it.
    expect(follower.badLines[0]!.line).toBe(3);
    expect(follower.offset).toBeGreaterThan(before);
  });

  it("starts over when the file was replaced rather than appended to", async () => {
    const file = await writeSession("-p", "s.jsonl", [
      line("u1", null, "2026-01-01T00:00:00.000Z"),
      line("u2", "u1", "2026-01-01T00:00:01.000Z"),
    ]);
    const follower = followTranscript(file);
    await follower.poll();
    expect(follower.records).toHaveLength(2);

    // `--resume` onto the same session id truncates: a shorter file with
    // different records. Keeping the old offset would read from mid-record.
    await writeFile(file, line("v1", null, "2026-01-02T00:00:00.000Z") + "\n", "utf8");
    expect(await follower.poll()).toBe(1);
    expect(follower.truncated).toBe(true);
    expect(follower.records).toHaveLength(1);
    expect(follower.badLines).toHaveLength(0);
  });
});

describe("loadTranscriptTrace", () => {
  it("reads a transcript larger than one chunk completely", async () => {
    const lines = Array.from({ length: 400 }, (_, index) =>
      JSON.stringify({
        type: "user",
        uuid: `u${index}`,
        parentUuid: index === 0 ? null : `u${index - 1}`,
        timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
        promptId: `p${index}`,
        sessionId: "s1",
        cwd: "/home/dev/code/demo",
        message: { role: "user", content: `prompt ${index} `.repeat(2000) },
      }),
    );
    const file = await writeSession("-p", "big.jsonl", lines);
    const size = (await stat(file)).size;
    // Four chunks at a small limit, to prove the loop rather than one big read.
    const { readChunk: chunkReader } = await import("../src/discover.js");
    const probe = await chunkReader(file, 0, 64 * 1024);
    expect(probe.offset).toBeLessThan(size);

    const trace = await loadTranscriptTrace(file);
    expect(trace.spans.filter((span) => span.kind === "message")).toHaveLength(400);
  });

  it("names a transcript with no prompt and no cwd after its session", async () => {
    const file = await writeSession("-p", "lonely.jsonl", [
      JSON.stringify({ type: "mode", mode: "normal", sessionId: "s1" }),
    ]);
    const trace = await loadTranscriptTrace(file);
    // Nothing in the body to name it after; the session id is still better than
    // the file name, because the same session id appears in the server's run list.
    expect(trace.name).toBe("claude session s1");
  });
});

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeProjectDir, listSessionFiles, newestSessionFile } from "../src/discover.js";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "agentarena-sessions-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Write a session file whose header carries a cwd; `age` orders mtime. */
async function writeSession(
  project: string,
  name: string,
  header: Record<string, unknown>,
  age = 0,
): Promise<string> {
  const dir = join(root, project);
  await mkdir(dir, { recursive: true });
  const file = join(dir, name);
  const lines = [JSON.stringify({ type: "session", version: 3, timestamp: new Date().toISOString(), ...header })];
  lines.push(JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: new Date().toISOString() }));
  await writeFile(file, lines.join("\n") + "\n", "utf8");
  if (age > 0) {
    const { utimes } = await import("node:fs/promises");
    const when = new Date(Date.now() - age);
    await utimes(file, when, when);
  }
  return file;
}

describe("listSessionFiles", () => {
  it("lists every project, newest first", async () => {
    await writeSession("--home-u-code-old--", "a.jsonl", { cwd: "/home/u/code/old" }, 5_000);
    await writeSession("--home-u-code-new--", "b.jsonl", { cwd: "/home/u/code/new" }, 1_000);
    const files = await listSessionFiles(root);
    expect(files.map((f) => f.sessionId)).toEqual(["b", "a"]);
    expect(files.every((f) => f.project.startsWith("--home-u-"))).toBe(true);
  });

  it("returns [] for a root that does not exist", async () => {
    expect(await listSessionFiles(join(root, "nope"))).toEqual([]);
  });
});

describe("newestSessionFile", () => {
  it("returns the newest file when no cwd is asked for", async () => {
    await writeSession("--home-u-code-old--", "a.jsonl", { cwd: "/home/u/code/old" }, 5_000);
    await writeSession("--home-u-code-new--", "b.jsonl", { cwd: "/home/u/code/new" }, 1_000);
    const file = await newestSessionFile({ root });
    expect(file).toMatch(/b\.jsonl$/);
  });

  it("prefers the newest session whose header cwd matches", async () => {
    await writeSession("--projects-demo--", "demo-old.jsonl", { cwd: "/projects/demo" }, 9_000);
    await writeSession("--projects-demo--", "demo-new.jsonl", { cwd: "/projects/demo" }, 2_000);
    await writeSession("--projects-other--", "other.jsonl", { cwd: "/projects/other" }, 500);
    const file = await newestSessionFile({ root, cwd: "/projects/demo" });
    expect(file).toMatch(/demo-new\.jsonl$/);
  });

  it("returns null instead of another project's session when the cwd has none", async () => {
    // Regression guard: when no session matched the requested cwd, the function
    // fell back to files[0] -- the globally newest file, which belongs to a
    // DIFFERENT project. A viewer asking for "this directory's most recent run"
    // silently opened someone else's session, with no signal that the filter
    // had matched nothing.
    await writeSession("--projects-other--", "other.jsonl", { cwd: "/projects/other" }, 500);
    const file = await newestSessionFile({ root, cwd: "/projects/nothing-here" });
    expect(file).toBeNull();
  });

  it("does not match a cwd that is only a prefix of another", async () => {
    // "/projects/demo" must not match "/projects/demo-two".
    await writeSession("--projects-demo-two--", "two.jsonl", { cwd: "/projects/demo-two" }, 100);
    const file = await newestSessionFile({ root, cwd: "/projects/demo" });
    expect(file).toBeNull();
  });
});

describe("listSessionFiles withCwd", () => {
  it("reports the header cwd instead of the lossy directory decode", async () => {
    // `--home-u-small-fish--` decodes to "/home/u/small/fish", which does not
    // exist: the encoding maps `-` in a real path to the same `-` it uses for
    // `/`. The header is the only source that knows the truth.
    await writeSession("--home-u-small-fish--", "a.jsonl", { cwd: "/home/u/small-fish" });
    const [file] = await listSessionFiles(root, { withCwd: true });
    expect(file?.cwdGuess).toBe("/home/u/small/fish");
    expect(file?.cwd).toBe("/home/u/small-fish");
  });

  it("leaves cwd out unless it is asked for", async () => {
    await writeSession("--home-u-code--", "a.jsonl", { cwd: "/home/u/code" });
    const [file] = await listSessionFiles(root);
    expect(file?.cwd).toBeUndefined();
  });

  it("reports null when a project has no readable header", async () => {
    await writeSession("--home-u-broken--", "a.jsonl", {});
    const [file] = await listSessionFiles(root, { withCwd: true });
    expect(file?.cwd).toBeNull();
    expect(file?.cwdGuess).toBe("/home/u/broken");
  });

  it("falls back to a sibling's cwd when the first header is unreadable", async () => {
    // listSessionFiles returns newest first, so make the unreadable one newest.
    await writeSession("--home-u-mixed--", "good.jsonl", { cwd: "/home/u/mixed" }, 5_000);
    const broken = await writeSession("--home-u-mixed--", "truncated.jsonl", {});
    const { writeFile } = await import("node:fs/promises");
    await writeFile(broken, '{"type":"session","cwd":"\n', "utf8");
    const files = await listSessionFiles(root, { withCwd: true });
    expect(files.map((f) => f.cwd)).toEqual(["/home/u/mixed", "/home/u/mixed"]);
  });
});

describe("decodeProjectDir", () => {
  it("decodes the encoded project directory", () => {
    expect(decodeProjectDir("--home-user-code-demo--")).toBe("/home/user/code/demo");
    expect(decodeProjectDir("--")).toBe("/");
  });

  it("is lossy for a path that contains a dash", () => {
    // Documented, not fixed: the encoding cannot distinguish `/` from `-`, so
    // this is why callers must prefer the header cwd for display.
    expect(decodeProjectDir("--home-u-small-fish--")).toBe("/home/u/small/fish");
  });
});

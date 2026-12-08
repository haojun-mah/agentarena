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

describe("decodeProjectDir", () => {
  it("decodes the encoded project directory", () => {
    expect(decodeProjectDir("--home-user-code-demo--")).toBe("/home/user/code/demo");
    expect(decodeProjectDir("--")).toBe("/");
  });
});

import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ketchSearchDriver, parseKetchResults, piModelDriver } from "../src/drivers.js";

describe("parseKetchResults", () => {
  it("parses the real ketch text format", () => {
    // Shape captured from `ketch search` on this machine.
    const output = `---
query: shellcheck sc2086
backend: exa
result_count: 2
---
ShellCheck: SC2086 — Double quote to prevent globbing and word splitting.
  https://www.shellcheck.net/wiki/SC2086
  Published: N/A

What is my correct way of writing
  https://github.com/koalaman/shellcheck/issues/2430
  Published: N/A
`;
    const results = parseKetchResults(output, 5);
    expect(results).toHaveLength(2);
    expect(results[0]).toEqual({
      title: "ShellCheck: SC2086 — Double quote to prevent globbing and word splitting.",
      url: "https://www.shellcheck.net/wiki/SC2086",
      snippet: "Published: N/A",
    });
    expect(results[1]?.url).toBe("https://github.com/koalaman/shellcheck/issues/2430");
  });

  it("does not mistake header metadata for a result title", () => {
    const results = parseKetchResults(
      ["---", "query: x", "backend: exa", "result_count: 1", "---", "Real title", "  https://a.test", ""].join("\n"),
      5,
    );
    expect(results[0]?.title).toBe("Real title");
  });

  it("respects the limit", () => {
    const output = [1, 2, 3]
      .map((n) => `Title ${n}\n  https://a.test/${n}\n  snippet\n`)
      .join("\n");
    expect(parseKetchResults(output, 2)).toHaveLength(2);
  });

  it("returns nothing for output with no URLs instead of throwing", () => {
    expect(parseKetchResults("no results found\n", 5)).toEqual([]);
  });
});

/**
 * A prompt that does not fit in argv.
 *
 * Linux caps a SINGLE argv string at 32 pages (131072 bytes); the driver used to
 * pass the whole prompt as one, so a research node whose findings accumulated
 * past that threw `spawn E2BIG` and killed the round. Measured on this host:
 * 130_000 chars still ran, 140_000 threw.
 */
const PAST_ARGV_LIMIT = 140_000;

describe("piModelDriver process contract", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "agentarena-drivers-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** A stand-in for `pi`: records the argv it received, then echoes stdin. */
  async function recordingCommand(name = "record-argv.sh"): Promise<{ command: string; argvFile: string }> {
    const argvFile = join(dir, "argv.txt");
    const command = join(dir, name);
    // `printf '%s\n' "$@"` writes one line per argv entry, so the test can tell
    // an empty argv from an argv that happens to contain the prompt.
    await writeFile(command, `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(argvFile)}\nexec cat\n`);
    await chmod(command, 0o755);
    return { command, argvFile };
  }

  it("delivers the prompt on stdin instead of in argv", async () => {
    const { command, argvFile } = await recordingCommand();
    const prompt = "line one\nline two";

    const result = await piModelDriver({ command }).complete({ prompt });

    const argv = (await readFile(argvFile, "utf8")).trim().split("\n");
    expect(argv).toContain("-p");
    expect(argv).not.toContain(prompt);
    // And the prompt really arrived: the stand-in echoes what it read on stdin.
    expect(result.text).toBe(prompt);
  });

  it("carries a prompt larger than the per-argument argv limit", async () => {
    const { command } = await recordingCommand();
    const prompt = "x".repeat(PAST_ARGV_LIMIT);

    const result = await piModelDriver({ command }).complete({ prompt });

    expect(result.text).toHaveLength(PAST_ARGV_LIMIT);
  });

  it("names the model command when it cannot be started", async () => {
    await expect(piModelDriver({ command: "agentarena-no-such-binary" }).complete({ prompt: "hi" })).rejects.toThrow(
      /model driver could not start "agentarena-no-such-binary"/,
    );
  });

  it("names the search command when it cannot be started", async () => {
    await expect(
      ketchSearchDriver({ command: "agentarena-no-such-binary" }).search({ query: "q", limit: 1 }),
    ).rejects.toThrow(/search driver could not start "agentarena-no-such-binary"/);
  });

  it("still surfaces a child's stderr for a non-zero exit", async () => {
    const command = join(dir, "fails.sh");
    await writeFile(command, "#!/bin/sh\necho 'query limit is invalid' >&2\nexit 3\n");
    await chmod(command, 0o755);

    await expect(piModelDriver({ command }).complete({ prompt: "hi" })).rejects.toThrow(/query limit is invalid/);
  });
});

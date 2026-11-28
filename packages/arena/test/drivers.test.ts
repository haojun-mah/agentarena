import { describe, expect, it } from "vitest";
import { parseKetchResults } from "../src/drivers.js";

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

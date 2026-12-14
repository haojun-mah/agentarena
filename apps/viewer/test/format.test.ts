import { describe, expect, it } from "vitest";
import {
  formatBytes,
  formatSessionStamp,
  formatDuration,
  formatOffset,
  formatTokens,
  spanDuration,
  spanPreview,
} from "../src/lib/format.js";

/**
 * Formatting is where a trace's numbers reach the user, and the viewer had no
 * tests for any of it. The bugs below share one shape: a value is rounded to the
 * precision being displayed and then printed in the unit chosen before that
 * rounding, so a number that rounds up across a unit boundary comes out one unit
 * too high — `60.0s` for a sub-minute span, `1m 60s`, `1000k` tokens,
 * `1024.0 KB`. Each number is right on its own; the pair is not.
 */
describe("formatDuration", () => {
  it("carries a rounded seconds value into the minute it reaches", () => {
    // `(59_960 / 1000).toFixed(1)` is "60.0" — a duration under a minute that
    // reads as sixty seconds instead of the minute it has rounded up to.
    expect(formatDuration(59_960)).toBe("1m 0s");
    expect(formatDuration(59_999)).toBe("1m 0s");
    expect(formatDuration(59_949)).toBe("59.9s");
  });

  it("never prints sixty seconds inside a minute", () => {
    // `Math.round((ms % 60_000) / 1000)` can return 60, which used to print as
    // "1m 60s" and "59m 60s": minutes and seconds formatted independently, each
    // rounded, neither carrying.
    expect(formatDuration(119_600)).toBe("2m 0s");
    expect(formatDuration(119_999)).toBe("2m 0s");
    expect(formatDuration(3_599_500)).toBe("1h 0m");
    expect(formatDuration(3_599_999)).toBe("1h 0m");
  });

  it("keeps the ordinary cases exactly as they were", () => {
    expect(formatDuration(null)).toBe("—");
    expect(formatDuration(undefined)).toBe("—");
    expect(formatDuration(Number.NaN)).toBe("—");
    expect(formatDuration(Number.POSITIVE_INFINITY)).toBe("—");
    expect(formatDuration(0)).toBe("0ms");
    expect(formatDuration(0.4)).toBe("0ms");
    expect(formatDuration(12)).toBe("12ms");
    expect(formatDuration(999)).toBe("999ms");
    expect(formatDuration(1000)).toBe("1.00s");
    expect(formatDuration(1234)).toBe("1.23s");
    expect(formatDuration(9999)).toBe("10.00s");
    expect(formatDuration(10_000)).toBe("10.0s");
    expect(formatDuration(45_200)).toBe("45.2s");
    expect(formatDuration(60_000)).toBe("1m 0s");
    expect(formatDuration(125_000)).toBe("2m 5s");
    expect(formatDuration(3_600_000)).toBe("1h 0m");
    expect(formatDuration(5_430_000)).toBe("1h 30m");
    expect(formatDuration(86_400_000)).toBe("24h 0m");
  });

  it("carries a millisecond value that rounds up to a whole second", () => {
    expect(formatDuration(999.6)).toBe("1.00s");
    expect(formatDuration(999.4)).toBe("999ms");
  });
});

describe("formatOffset", () => {
  it("prints a negative offset as a negative number", () => {
    // Both branches tested `delta < 1000`, which is true for every negative, so
    // a span before the trace origin printed "+-1500ms": a sign, then the sign
    // of the number.
    expect(formatOffset(-1500, 0)).toBe("-1.5s");
    expect(formatOffset(-400, 0)).toBe("-400ms");
    expect(formatOffset(-59_960, 0)).toBe("-1m 0s");
  });

  it("formats positive offsets the way durations are formatted", () => {
    expect(formatOffset(0, 0)).toBe("+0ms");
    expect(formatOffset(400, 0)).toBe("+400ms");
    expect(formatOffset(1500, 0)).toBe("+1.5s");
    expect(formatOffset(59_960, 0)).toBe("+1m 0s");
  });

  it("honours the origin rather than assuming zero", () => {
    expect(formatOffset(5_400, 5_000)).toBe("+400ms");
    expect(formatOffset(5_000, 6_500)).toBe("-1.5s");
  });

  it("degrades on a non-finite timestamp instead of printing NaN", () => {
    expect(formatOffset(Number.NaN, 0)).toBe("—");
  });
});

describe("formatTokens", () => {
  it("carries a rounded count into the next unit", () => {
    // `(999_500 / 1000).toFixed(0)` is "1000" — four digits under a suffix that
    // means thousands.
    expect(formatTokens(999_500)).toBe("1.00M");
    expect(formatTokens(999_999)).toBe("1.00M");
    expect(formatTokens(999_000)).toBe("999k");
  });

  it("keeps the ordinary cases exactly as they were", () => {
    expect(formatTokens(undefined)).toBe("—");
    expect(formatTokens(0)).toBe("—");
    expect(formatTokens(1)).toBe("1");
    expect(formatTokens(999)).toBe("999");
    expect(formatTokens(1000)).toBe("1.0k");
    expect(formatTokens(1234)).toBe("1.2k");
    expect(formatTokens(9999)).toBe("10.0k");
    expect(formatTokens(10_000)).toBe("10k");
    expect(formatTokens(12_345)).toBe("12k");
    expect(formatTokens(1_000_000)).toBe("1.00M");
    expect(formatTokens(2_500_000)).toBe("2.50M");
  });
});

describe("formatBytes", () => {
  it("carries a rounded size into the next unit", () => {
    // `(1_048_575 / 1024).toFixed(1)` is "1024.0" — a kilobyte count with four
    // digits, one byte below the megabyte that would have been exact.
    expect(formatBytes(1_048_575)).toBe("1.0 MB");
    expect(formatBytes(1_073_741_823)).toBe("1.0 GB");
  });

  it("keeps the ordinary cases exactly as they were", () => {
    expect(formatBytes(undefined)).toBe("—");
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1023)).toBe("1023 B");
    expect(formatBytes(1024)).toBe("1.0 KB");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(1_048_576)).toBe("1.0 MB");
    expect(formatBytes(10_485_760)).toBe("10.0 MB");
  });
});

describe("spanDuration", () => {
  it("returns null for a span that has not ended", () => {
    expect(spanDuration({ end: null, start: 100 } as never)).toBeNull();
  });

  it("clamps a clock skew instead of reporting a negative duration", () => {
    expect(spanDuration({ end: 90, start: 100 } as never)).toBe(0);
    expect(spanDuration({ end: 150, start: 100 } as never)).toBe(50);
  });
});

describe("spanPreview", () => {
  it("prefers text content and collapses whitespace", () => {
    const span = {
      content: [{ type: "text", text: "  hello \n  world  " }],
      attributes: {},
    } as never;
    expect(spanPreview(span)).toBe("hello world");
  });

  it("shows the first tool call argument when there is no text", () => {
    const span = {
      content: [{ type: "toolCall", arguments: { query: "why is the sky blue" } }],
      attributes: {},
    } as never;
    expect(spanPreview(span)).toBe("query=why is the sky blue");
  });

  it("falls back to the error message, then to an input attribute", () => {
    expect(spanPreview({ content: [], errorMessage: "boom", attributes: {} } as never)).toBe("boom");
    expect(spanPreview({ content: [], attributes: { command: "ls -la" } } as never)).toBe("ls -la");
  });

  it("returns an empty string rather than throwing on a bare span", () => {
    expect(spanPreview({ attributes: {} } as never)).toBe("");
  });
});

describe("formatSessionStamp", () => {
  it("keeps the date's separators and only rewrites the time", () => {
    // The bug this replaces rewrote every `-NN-` pair, so the date came out
    // `2026:12:03` -- correct digits, wrong grammar, and a value a reader parses
    // as something other than a date.
    expect(formatSessionStamp("2026-12-03T04-01-31-339Z_01a23a10.jsonl")).toBe(
      "2026-12-03 04:01:31.339",
    );
    expect(formatSessionStamp("2026-12-03T04-01-31-339Z_01a23a10")).not.toContain("2026:12");
  });

  it("returns an unrecognised stamp unchanged rather than mangling it", () => {
    expect(formatSessionStamp("not-a-stamp_uuid")).toBe("not-a-stamp");
  });
});

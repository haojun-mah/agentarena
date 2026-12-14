import type { Span, SpanKind } from "@agentarena/schema";

/** Round to one decimal place. */
const round1 = (value: number): number => Math.round(value * 10) / 10;

/**
 * Format a duration for display.
 *
 * Every unit is carried into the next one *after* rounding, not before. The old
 * version chose the unit from the raw value and then rounded the remainder
 * inside it, so a value just under a boundary printed one unit too high:
 * `59_960ms` became `60.0s`, `119_600ms` became `1m 60s`, `3_599_500ms` became
 * `59m 60s`. Round to a displayable number of seconds, then let 60 seconds
 * become a minute, and 60 minutes an hour.
 */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  if (ms < 1) return "0ms";
  // Round the milliseconds before deciding the unit, or a value like 999.6
  // prints as "1000ms" instead of the second it has rounded up to.
  const wholeMs = Math.round(ms);
  if (wholeMs < 1000) return `${wholeMs}ms`;
  // Under ten seconds a hundredth is readable; above that a tenth is.
  const seconds = ms < 10_000 ? Math.round(ms / 10) / 100 : round1(ms / 1000);
  if (seconds < 60) return `${seconds.toFixed(ms < 10_000 ? 2 : 1)}s`;
  // Whole seconds again, and only then split into minutes: rounding twice would
  // turn 90.5 minutes into "1h 31m".
  const totalSeconds = Math.round(seconds);
  if (totalSeconds < 3600) {
    return `${Math.floor(totalSeconds / 60)}m ${totalSeconds % 60}s`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  return `${Math.floor(totalMinutes / 60)}h ${totalMinutes % 60}m`;
}

/**
 * Format a token count with a k/M suffix.
 *
 * The suffix is chosen from the rounded value, so a count that rounds up to a
 * full thousand prints as `1.00M` rather than the four-digit `1000k` the old
 * unit-first order produced.
 */
export function formatTokens(n: number | undefined): string {
  if (n === undefined || n === 0) return "—";
  if (n < 1000) return String(n);
  if (n < 1_000_000) {
    const thousands = n < 10_000 ? round1(n / 1000) : Math.round(n / 1000);
    if (thousands < 1000) return `${thousands.toFixed(n < 10_000 ? 1 : 0)}k`;
    return "1.00M";
  }
  return `${(n / 1_000_000).toFixed(2)}M`;
}

export function formatCost(n: number | undefined): string {
  if (n === undefined || n === 0) return "—";
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

export function formatClock(ts: number): string {
  return new Date(ts).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function formatDateTime(ts: number): string {
  return new Date(ts).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * Relative offset from the trace start, e.g. `+12.4s`.
 *
 * The sign is chosen once, and the magnitude goes through `formatDuration`, so a
 * span that started before the trace origin reads `-1.5s` instead of `+-1500ms`
 * and an offset past a minute carries into `+1m 0s` like every other duration.
 */
export function formatOffset(ts: number, origin: number): string {
  const delta = ts - origin;
  if (!Number.isFinite(delta)) return "—";
  const sign = delta < 0 ? "-" : "+";
  const magnitude = Math.abs(delta);
  if (magnitude < 1000) return `${sign}${Math.round(magnitude)}ms`;
  // Under a minute the offset keeps its own one-decimal form (`+12.4s`), but
  // the rounding has to be checked against the minute boundary, or 59.96s
  // prints as `60.0s` instead of the minute it rounds up to.
  if (round1(magnitude / 1000) < 60) return `${sign}${round1(magnitude / 1000).toFixed(1)}s`;
  // Past a minute it uses the duration format, so it carries into minutes and
  // hours like every other duration on the page.
  return `${sign}${formatDuration(magnitude)}`;
}

export function formatBytes(n: number | undefined): string {
  if (n === undefined) return "—";
  if (n < 1024) return `${n} B`;
  // Same carry as the durations: round first, then take the unit from what was
  // rounded, so one byte under a megabyte does not print `1024.0 KB`.
  const kb = round1(n / 1024);
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = round1(n / (1024 * 1024));
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${round1(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export const KIND_LABEL: Record<SpanKind, string> = {
  agent: "agent",
  llm: "llm",
  tool: "tool",
  retrieval: "retrieval",
  embedding: "embedding",
  thinking: "thinking",
  message: "message",
  loop: "loop",
  node: "node",
  error: "error",
  custom: "custom",
};

/**
 * Hex palette for SVG contexts (minimap fills), where CSS custom properties are
 * not reliably resolved. Keep in sync with the `--kind-*` vars in styles.css.
 */
export const KIND_COLOR: Record<SpanKind, string> = {
  agent: "var(--kind-agent)",
  llm: "var(--kind-llm)",
  tool: "var(--kind-tool)",
  retrieval: "var(--kind-retrieval)",
  embedding: "var(--kind-embedding)",
  thinking: "var(--kind-thinking)",
  message: "var(--kind-message)",
  loop: "var(--kind-loop)",
  node: "var(--kind-node)",
  error: "var(--kind-error)",
  custom: "var(--kind-custom)",
};

export function spanDuration(span: Span): number | null {
  if (span.end === null) return null;
  return Math.max(0, span.end - span.start);
}

export function spanPreview(span: Span): string {
  for (const block of span.content ?? []) {
    if (block.type === "text" || block.type === "thinking") {
      const text = block.text.replace(/\s+/g, " ").trim();
      if (text) return text.slice(0, 120);
    }
    if (block.type === "toolCall") {
      const args = block.arguments;
      if (args && typeof args === "object") {
        const first = Object.entries(args as Record<string, unknown>)[0];
        if (first) return `${first[0]}=${formatValue(first[1]).slice(0, 80)}`;
      }
    }
    if (block.type === "toolResult") {
      const text = block.text.replace(/\s+/g, " ").trim();
      if (text) return text.slice(0, 120);
    }
  }
  const errorMessage = span.errorMessage;
  if (errorMessage) return errorMessage.slice(0, 120);
  const input = span.attributes?.input ?? span.attributes?.command;
  if (typeof input === "string") return input.slice(0, 120);
  if (input && typeof input === "object") return JSON.stringify(input).slice(0, 120);
  return "";
}

/**
 * Turn a pi session filename stamp into the readable time it encodes.
 *
 * Files are named `2026-12-03T04-01-31-339Z_<uuid>.jsonl`: an ISO date, then a
 * time whose colons are dashes so the name is a valid one. Rendering it by
 * substituting every `-NN-` pair for a colon also rewrote the DATE, so
 * `2026-12-03` came out `2026:12:03` — a date with the wrong separators, which
 * reads as a different kind of value entirely. Date and time are separated first
 * here, and only the time part is rewritten.
 */
export function formatSessionStamp(sessionId: string): string {
  const stamp = sessionId.split("_")[0] ?? sessionId;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/.exec(stamp);
  if (!match) return stamp;
  const [, year, month, day, hour, minute, second, ms] = match;
  return `${year}-${month}-${day} ${hour}:${minute}:${second}.${ms}`;
}

export function formatValue(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

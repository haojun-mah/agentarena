import type { Span, SpanKind } from "@agentarena/schema";

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  if (ms < 1) return "0ms";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  if (minutes < 60) return `${minutes}m ${seconds}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

export function formatTokens(n: number | undefined): string {
  if (n === undefined || n === 0) return "—";
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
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

/** Relative offset from the trace start, e.g. `+12.4s`. */
export function formatOffset(ts: number, origin: number): string {
  const delta = ts - origin;
  return delta < 1000 ? `+${Math.round(delta)}ms` : `+${(delta / 1000).toFixed(1)}s`;
}

export function formatBytes(n: number | undefined): string {
  if (n === undefined) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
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
  agent: "#7c8cff",
  llm: "#9d7cff",
  tool: "#3fbf8f",
  retrieval: "#4bb8d4",
  embedding: "#56c2a8",
  thinking: "#b58a5b",
  message: "#7f96b8",
  loop: "#ffb454",
  node: "#ff8a5b",
  error: "#ff5c72",
  custom: "#7f96b8",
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

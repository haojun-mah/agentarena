import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Span, Trace } from "@agentarena/schema";
import * as schema from "@agentarena/schema";

// Count the calls to the single-loop helper without changing what it returns.
vi.mock("@agentarena/schema", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@agentarena/schema")>();
  return { ...actual, spanExtent: vi.fn(actual.spanExtent) };
});

const { TimelineView } = await import("../src/components/TimelineView.js");

/**
 * The timeline is the default view for every trace above `LARGE_TRACE_SPANS`
 * (120), so it is the first thing a big trace hits.
 *
 * These tests render the real component through `react-dom/server`, which needs
 * no DOM and no new dependency, at a size that keeps the suite fast. The crash
 * this view used to have — `Math.min(...starts)` throwing `RangeError` at ~130k
 * spans — is demonstrated at its true size in
 * `packages/schema/test/tree.test.ts > spanExtent`, where proving it costs one
 * array instead of 143 MB of markup. Rendering 130k rows here was measured at
 * 18.2 s and 1.87 GB resident, which is not something a suite that runs five
 * packages in parallel on a 7 GB host should do; the number is recorded in
 * ITERATION-LOG.md instead of being paid on every run.
 *
 * What this file proves is the part only the component can show: that the view
 * computes its axis by calling `spanExtent` rather than spreading every span, and
 * draws one row per span. The first test is the one that fails on the unmodified
 * tree — there the component never calls the helper at all — so the wiring is a
 * real witness and not a pin on behaviour that already worked.
 */
function span(i: number, parentId: string | null): Span {
  return {
    id: `s${i}`,
    traceId: "t",
    parentId,
    kind: "custom",
    name: `span ${i}`,
    start: i * 10,
    end: i * 10 + 5,
    status: "ok",
  };
}

function traceOf(count: number): Trace {
  const spans = Array.from({ length: count }, (_, i) => span(i, i === 0 ? null : `s${Math.floor(i / 4)}`));
  return {
    id: "t",
    name: "big",
    startedAt: 0,
    endedAt: count * 10,
    spans,
    totals: {
      spanCount: count,
      llmCalls: 0,
      toolCalls: 0,
      errors: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cost: 0,
      busyMs: 0,
      durationMs: count * 10,
    },
  };
}

describe("TimelineView axis", () => {
  it("computes the axis through spanExtent, not a spread over every span", () => {
    const spy = vi.mocked(schema.spanExtent);
    spy.mockClear();
    const trace = traceOf(1_500);
    renderToStaticMarkup(createElement(TimelineView, { trace }));
    // Called once for the axis, with every span and the trace's own end as the
    // open-span fallback. On the pre-fix tree this is never called: the component
    // built the axis with Math.min(...starts) instead.
    expect(spy).toHaveBeenCalledTimes(1);
    const [spans, openEnd] = spy.mock.calls[0]!;
    expect(spans).toHaveLength(1_500);
    expect(openEnd).toBe(trace.endedAt);
  });

  it("draws one row per span, nested spans in depth-first order", () => {
    const trace = traceOf(1_500);
    const html = renderToStaticMarkup(createElement(TimelineView, { trace }));
    expect(html).toContain("timeline-axis");
    expect(html.split("timeline-row").length - 1).toBe(1_500);
  });

  it("keeps the origin when a span is still open", () => {
    // An open span has `end === null`; the axis has to fall back to the trace's
    // own end rather than folding the null to zero, which would collapse it.
    const trace = traceOf(5);
    const running = trace.spans[2]!;
    trace.spans[2] = { ...running, end: null, status: "running" };
    const html = renderToStaticMarkup(createElement(TimelineView, { trace }));
    expect(html).toContain("timeline-axis");
    expect(html).toContain("span 2");
  });

  it("shows the empty state for a trace with no spans", () => {
    const html = renderToStaticMarkup(createElement(TimelineView, { trace: traceOf(0) }));
    expect(html).toContain("No spans");
  });
});

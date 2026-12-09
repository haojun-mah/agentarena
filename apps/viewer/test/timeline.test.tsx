import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Span, Trace } from "@agentarena/schema";
import * as schema from "@agentarena/schema";
import { buildForest, flattenForest } from "@agentarena/schema";

// Count the calls to the single-loop helper without changing what it returns.
vi.mock("@agentarena/schema", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@agentarena/schema")>();
  return { ...actual, spanExtent: vi.fn(actual.spanExtent) };
});

const { TimelineView } = await import("../src/components/TimelineView.js");

/**
 * Imported inside the test bodies, not at file scope: `window.js` does not exist
 * on the baseline arm, and a top-level import of a missing module fails while the
 * file is being collected — reported as `FAIL test/timeline.test.tsx [
 * test/timeline.test.tsx ]` with no test name, which is invisible to the
 * failing-test diff that decides whether the new tests really fail without the
 * fix.
 */
async function rowHeight(): Promise<number> {
  const module = await import("../src/lib/window.js");
  return module.TIMELINE_ROW_HEIGHT;
}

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
 * that it draws the rows its viewport can show — a prefix of the depth-first
 * order — over a spacer that still describes every row. The `spanExtent` test is
 * the one that fails on the tree before iteration 18 and the windowing test is the
 * one that fails before iteration 19, so both are witnesses and not pins on
 * behaviour that already worked.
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

  it("draws the rows in depth-first order, and says how tall the undrawn rest is", async () => {
    // Before iteration 19 this test asserted one row per span (1,500 rows). That
    // expectation was the defect: the view now draws the rows the viewport can
    // show. What still has to hold — and what this pins — is that the drawn rows
    // are the FIRST rows of the depth-first order, in that order, and that the
    // spacer carries the height of every row, not just the drawn ones.
    const TIMELINE_ROW_HEIGHT = await rowHeight();
    const trace = traceOf(1_500);
    const html = renderToStaticMarkup(createElement(TimelineView, { trace }));
    expect(html).toContain("timeline-axis");
    const drawn = [...html.matchAll(/title="span (\d+) ·/g)].map((m) => Number(m[1]));
    const expected = flattenForest(buildForest(trace.spans)).map((node) => Number(node.span.id.slice(1)));
    expect(drawn.length).toBeGreaterThan(0);
    expect(drawn.length).toBeLessThan(1_500);
    expect(drawn).toEqual(expected.slice(0, drawn.length));
    expect(html).toContain(`height:${1_500 * TIMELINE_ROW_HEIGHT}px`);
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

  /**
   * Windowing: the view draws one screenful of rows, not one per span, while the
   * spacer underneath it keeps the full height so the scrollbar and the axis
   * still describe the whole trace.
   *
   * 20,000 spans is chosen to be cheap to render here (0.1 s) and still absurd as
   * markup: before this change the document held 20,000 rows, which measured as
   * 1.13 M DOM nodes at 140,000 spans and crashed the tab. The large-input
   * arithmetic is proved on the array in `test/window.test.tsx`; this is the
   * witness that the component actually goes through it.
   */
  it("draws a viewport of rows, not one row per span, for a 20,000-span trace", async () => {
    const TIMELINE_ROW_HEIGHT = await rowHeight();
    const html = renderToStaticMarkup(createElement(TimelineView, { trace: traceOf(20_000) }));
    const rows = html.split("timeline-row").length - 1;
    expect(rows).toBeGreaterThan(0);
    expect(rows).toBeLessThan(80);
    // The spacer still says how tall the whole list is: a spacer covering only
    // the drawn slice would truncate the trace to one screenful.
    expect(html).toContain(`height:${20_000 * TIMELINE_ROW_HEIGHT}px`);
  });

  it("still draws every row when they all fit, so a small trace is untouched", async () => {
    const TIMELINE_ROW_HEIGHT = await rowHeight();
    // Windowing must not clip a trace that fits on one screen: that would be a
    // worse defect than the one being fixed, and no screenshot of ten spans
    // would show it.
    const html = renderToStaticMarkup(createElement(TimelineView, { trace: traceOf(10) }));
    expect(html.split("timeline-row").length - 1).toBe(10);
    expect(html).toContain(`height:${10 * TIMELINE_ROW_HEIGHT}px`);
  });
});

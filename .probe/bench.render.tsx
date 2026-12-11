// Measurement harness for the timeline render cost. Run through vitest so the
// TSX component and the workspace package resolve exactly as the suite sees them:
//
//   cp .probe/bench.render.tsx apps/viewer/test/_bench.render.tsx
//   cd apps/viewer && node_modules/.bin/vitest --run test/_bench.render.tsx
//   rm apps/viewer/test/_bench.render.tsx
//
// Reports wall time and markup size for the real component at several span
// counts, plus the algebra cost separately so a slow view can be located.
import { createElement } from "react";
import { describe, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { buildForest, flattenForest, buildTimelineRows, spanExtent } from "@agentarena/schema";
import type { Span, Trace } from "@agentarena/schema";
import { TimelineView } from "../src/components/TimelineView.js";

const COUNTS = (process.env.BENCH_COUNTS ?? "1000,10000,140000")
  .split(",")
  .map((v) => Number(v.trim()))
  .filter((v) => Number.isFinite(v) && v > 0);

function span(i: number, parentId: string | null): Span {
  return {
    id: `s${i}`,
    traceId: "t",
    parentId,
    kind: "tool",
    name: `span ${i} — a realistic label with some length to it`,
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
      spanCount: count, llmCalls: 0, toolCalls: 0, errors: 0,
      inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: 0,
      busyMs: 0, durationMs: count * 10,
    },
  };
}

describe("timeline render cost", () => {
  for (const count of COUNTS) {
    it(`renders ${count} spans`, () => {
      const trace = traceOf(count);
      const before = process.memoryUsage().rss;

      let t = performance.now();
      const ordered = flattenForest(buildForest(trace.spans)).map((n) => n.span);
      const algebraMs = performance.now() - t;

      t = performance.now();
      const rows = buildTimelineRows(ordered);
      const rowsMs = performance.now() - t;

      t = performance.now();
      const extent = spanExtent(ordered, trace.endedAt);
      const extentMs = performance.now() - t;

      t = performance.now();
      const html = renderToStaticMarkup(createElement(TimelineView, { trace }));
      const renderMs = performance.now() - t;

      const peak = process.memoryUsage().rss;
      const bytes = Buffer.byteLength(html);
      const rowCount = html.split("timeline-row").length - 1;
      // eslint-disable-next-line no-console
      console.log(
        `BENCH ${JSON.stringify({
          spans: count,
          algebraMs: +algebraMs.toFixed(1),
          timelineRowsMs: +rowsMs.toFixed(1),
          extentMs: +extentMs.toFixed(1),
          renderMs: +renderMs.toFixed(1),
          totalMs: +(algebraMs + rowsMs + extentMs + renderMs).toFixed(1),
          htmlBytes: bytes,
          htmlMb: +(bytes / 1024 / 1024).toFixed(1),
          rowsBuilt: rows.length,
          rowsInMarkup: rowCount,
          extent,
          rssMb: +(peak / 1024 / 1024).toFixed(0),
          rssGrowthMb: +((peak - before) / 1024 / 1024).toFixed(0),
        })}`,
      );
    });
  }
});

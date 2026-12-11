// Reproduce the timeline's cost on a large trace, with real numbers.
//
//   node .probe/render-cost.mjs <spanCount>
//
// Builds the same five-package-built modules the viewer imports, renders the real
// TimelineView through react-dom/server, and reports wall time, markup bytes and
// peak RSS. This is the measurement iteration 18 said was the honest next
// candidate: a 140k-span trace renders in 18.2 s producing 143 MB of HTML.
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";

const require = createRequire(import.meta.url);
const count = Number(process.argv[2] ?? 140_000);

const { spanExtent, buildForest, flattenForest, buildTimelineRows } = await import(
  "../packages/schema/dist/index.js"
);

function span(i, parentId) {
  return {
    id: `s${i}`,
    traceId: "t",
    parentId,
    kind: "tool",
    name: `span ${i}`,
    start: i * 10,
    end: i * 10 + 5,
    status: "ok",
  };
}

function traceOf(n) {
  const spans = Array.from({ length: n }, (_, i) => span(i, i === 0 ? null : `s${Math.floor(i / 4)}`));
  return {
    id: "t",
    name: "big",
    startedAt: 0,
    endedAt: n * 10,
    spans,
    totals: {
      spanCount: n, llmCalls: 0, toolCalls: 0, errors: 0,
      inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: 0,
      busyMs: 0, durationMs: n * 10,
    },
  };
}

const trace = traceOf(count);

// --- the algebra, measured separately so a slow component can be located ---
let t0 = performance.now();
const ordered = flattenForest(buildForest(trace.spans)).map((n) => n.span);
const tAlgebra = performance.now() - t0;

t0 = performance.now();
const rows = buildTimelineRows(ordered);
const tRows = performance.now() - t0;

t0 = performance.now();
const extent = spanExtent(ordered, trace.endedAt);
const tExtent = performance.now() - t0;

// --- the component ---
const { createElement } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");

globalThis.__AGENTARENA_NO_STORE__ = true;
const { TimelineView } = await import("../apps/viewer/dist/assets/index.js").catch(() => ({}));

t0 = performance.now();
let html;
let tRender;
if (TimelineView) {
  html = renderToStaticMarkup(createElement(TimelineView, { trace }));
  tRender = performance.now() - t0;
} else {
  tRender = NaN;
}

function rowsMarkup() {
  // Fallback: reproduce the component's own markup shape without React, which is
  // what the browser would still have to parse. Kept only so a missing built
  // bundle reports something rather than nothing.
  return rows
    .map((row) => {
      const s = row.span;
      const end = s.end === null ? trace.endedAt : s.end;
      const left = ((s.start - extent.min) / Math.max(extent.max - extent.min, 1)) * 100;
      const width = Math.max(((end - s.start) / Math.max(extent.max - extent.min, 1)) * 100, 0.25);
      return `<div class="timeline-row"><div class="timeline-label"><span class="timeline-label-text">${s.name}</span></div><div class="timeline-track"><div class="timeline-bar" style="left:${left.toFixed(4)}%;width:${width.toFixed(4)}%"></div></div></div>`;
    })
    .join("");
}

const fallback = rowsMarkup();
const peak = process.memoryUsage().rss;

console.log(JSON.stringify({
  spans: count,
  algebraMs: +tAlgebra.toFixed(1),
  timelineRowsMs: +tRows.toFixed(1),
  extentMs: +tExtent.toFixed(1),
  renderMs: Number.isNaN(tRender) ? null : +tRender.toFixed(1),
  htmlBytes: html ? Buffer.byteLength(html) : Buffer.byteLength(fallback),
  htmlSource: html ? "TimelineView(react-dom/server)" : "markup-shape fallback",
  rows: rows.length,
  peakRssMb: +(peak / 1024 / 1024).toFixed(0),
}, null, 2));

import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Trace } from "@agentarena/schema";
import { spanExtent, flattenForest, buildForest, buildTimelineRows } from "@agentarena/schema";
import { formatDuration, KIND_COLOR, KIND_LABEL } from "../lib/format.js";
import {
  hoverSpan,
  selectSpan,
  TIMELINE_ROW_HEIGHT,
  timelineWindow,
  useViewerSelector,
} from "../lib/index.js";

/**
 * Gantt-style timeline. Rows are in depth-first start order so the vertical axis
 * reads like a transcript, while the horizontal axis shows real overlap — the
 * one thing a tree view can never show you (parallel tool calls, LLM latency
 * hiding under tool time).
 *
 * Only the rows the scroll viewport can show are in the DOM (`timelineWindow`),
 * while the list keeps its full height so the scrollbar and the axis still
 * describe the whole trace. Drawing every row is what this view used to do, and
 * it does not merely get slow: a 140,000-span trace — admitted by the server's
 * 32 MiB body cap — grew the DOM to 1,130,015 nodes with a 398 MB heap and killed
 * the tab before the first paint on this host.
 */

const LABEL_WIDTH = 240;
const TICKS = 6;

/**
 * Viewport assumed before the scroll container has been measured (server-side
 * rendering, and the first commit in the browser). It has to be a real number
 * rather than "draw everything": rows are created during the commit, so an
 * unmeasured first render that drew the whole list would build every row before
 * the layout effect could ask how tall the viewport is — which is the cost this
 * change exists to remove.
 */
const DEFAULT_VIEWPORT_HEIGHT = 720;

export function TimelineView({ trace }: { trace: Trace }) {
  const selectedId = useViewerSelector((s) => s.selectedId);
  const hoveredId = useViewerSelector((s) => s.hoveredId);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [viewport, setViewport] = useState({ scrollTop: 0, height: DEFAULT_VIEWPORT_HEIGHT });

  const { rows, origin, span, ticks } = useMemo(() => {
    const ordered = flattenForest(buildForest(trace.spans)).map((n) => n.span);
    const rowsLocal = buildTimelineRows(ordered);
    // One loop over the spans, not two spreads: `Math.min(...starts)` blows the
    // stack at ~130k spans, which the server's 32 MiB body cap admits and the
    // uncapped session loader exceeds routinely on a long session. The timeline
    // is the default view above LARGE_TRACE_SPANS, so this threw on exactly the
    // traces the viewer was designed to read.
    const extent = spanExtent(ordered, trace.endedAt ?? Date.now());
    const min = extent ? extent.min : trace.startedAt;
    const max = extent ? extent.max : min + 1;
    const total = Math.max(max - min, 1);
    const tickValues = Array.from({ length: TICKS + 1 }, (_, i) => {
      const at = min + (total * i) / TICKS;
      return { pct: (i / TICKS) * 100, label: formatDuration(at - min) };
    });
    return { rows: rowsLocal, origin: min, span: total, ticks: tickValues };
  }, [trace]);

  // Measure on layout, and keep measuring: opening or closing the detail panel
  // resizes the canvas, and a height that is only read on scroll leaves a blank
  // band at the bottom of the list until the next wheel event.
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const sync = () => {
      setViewport((previous) =>
        previous.scrollTop === element.scrollTop && previous.height === element.clientHeight
          ? previous
          : { scrollTop: element.scrollTop, height: element.clientHeight },
      );
    };
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(sync);
    observer.observe(element);
    return () => observer.disconnect();
  }, [trace.id]);

  if (rows.length === 0) {
    return <div className="empty"><div className="empty-title">No spans</div></div>;
  }

  const windowed = timelineWindow({
    rowCount: rows.length,
    scrollTop: viewport.scrollTop,
    viewportHeight: viewport.height,
  });
  // `top` is the row's place in the whole list, not in the drawn slice, so each
  // row sits where the scrollbar says it does while the viewport moves over it.
  const drawn = rows
    .slice(windowed.start, windowed.end)
    .map((row, index) => ({ row, top: (windowed.start + index) * TIMELINE_ROW_HEIGHT }));

  return (
    <div className="timeline">
      <div className="timeline-axis">
        <div />
        <div className="timeline-axis-track">
          {ticks.map((tick) => (
            <div key={tick.pct} style={{ left: `${tick.pct}%` }} className="timeline-tick">
              {tick.label}
            </div>
          ))}
        </div>
      </div>

      <div
        className="timeline-scroll"
        ref={scrollRef}
        onScroll={() => {
          const element = scrollRef.current;
          if (!element) return;
          const next = { scrollTop: element.scrollTop, height: element.clientHeight };
          setViewport((previous) =>
            previous.scrollTop === next.scrollTop && previous.height === next.height ? previous : next,
          );
        }}
      >
        {/* Full-height spacer: the scrollbar describes every row, not just the drawn ones. */}
        <div className="timeline-spacer" style={{ height: windowed.totalHeight }}>
          {drawn.map(({ row, top }) => {
            const s = row.span;
            const open = s.end === null;
            const end = open ? origin + span : (s.end as number);
            const left = ((s.start - origin) / span) * 100;
            const width = Math.max(((end - s.start) / span) * 100, 0.25);
            const isSelected = s.id === selectedId;
            const dimmed = hoveredId !== null && hoveredId !== s.id && !isSelected;

            return (
              <div
                key={s.id}
                className={`timeline-row${isSelected ? " selected" : ""}${dimmed ? " dimmed" : ""}`}
                style={{ top, height: TIMELINE_ROW_HEIGHT }}
                onClick={() => selectSpan(s.id)}
                onMouseEnter={() => hoverSpan(s.id)}
                onMouseLeave={() => hoverSpan(null)}
                title={`${s.name} · ${formatDuration(open ? null : end - s.start)}`}
              >
                <div
                  className="timeline-label"
                  style={{
                    paddingLeft: 10 + Math.min(row.depth, 6) * 11,
                    ["--node-kind" as string]: KIND_COLOR[s.kind],
                  }}
                >
                  <span style={{ color: KIND_COLOR[s.kind], fontSize: 9, fontFamily: "var(--mono)" }}>
                    {KIND_LABEL[s.kind]}
                  </span>
                  <span className="timeline-label-text">{s.name}</span>
                </div>
                <div className="timeline-track">
                  {ticks.map((tick) => (
                    <div key={tick.pct} className="timeline-gridline" style={{ left: `${tick.pct}%` }} />
                  ))}
                  <div
                    className={`timeline-bar${open ? " running" : ""}`}
                    style={{
                      left: `${left}%`,
                      width: `${width}%`,
                      ["--node-kind" as string]: KIND_COLOR[s.kind],
                      background: KIND_COLOR[s.kind],
                    }}
                  >
                    <span
                      style={{
                        position: "absolute",
                        left: 5,
                        top: -1,
                        fontSize: 9.5,
                        fontFamily: "var(--mono)",
                        color: "#0b0d10",
                        fontWeight: 600,
                        whiteSpace: "nowrap",
                        pointerEvents: "none",
                      }}
                    >
                      {width > 6 ? formatDuration(open ? null : end - s.start) : ""}
                    </span>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export { LABEL_WIDTH };

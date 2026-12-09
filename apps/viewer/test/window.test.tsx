/**
 * Row windowing of the timeline: the arithmetic.
 *
 * The timeline used to put one row — thirteen DOM elements — per span in the
 * document. That is correct markup and unusable software at trace sizes the
 * repo's own ingest admits: measured in Chrome on this host, a 140,000-span
 * trace reached 1,130,015 DOM nodes with a 398 MB heap and crashed the renderer
 * before it painted, while 10,000 spans already cost 105 ms per scroll frame and
 * 10.8 MB of markup.
 *
 * The suite cannot afford to render 140,000 rows (18.2 s and 1.87 GB resident,
 * measured for the iteration-18 arm), so the arithmetic is proved here on the
 * row count alone and `apps/viewer/test/timeline.test.tsx` proves the component
 * draws through it at 20,000 spans — cheap to render, and still 20,000 rows of
 * markup before this change.
 *
 * The module is imported inside each test on purpose. A static import of a file
 * that does not exist yet fails while the file is being collected, which vitest
 * reports as `FAIL test/window.test.tsx [ test/window.test.tsx ]` — a failure
 * with no test name. That is invisible to a failing-test diff, so the baseline
 * arm would report "nothing failed" for a file whose every test was supposed to
 * fail. Imported from inside the test body, each one fails by name instead.
 */
import { describe, expect, it } from "vitest";

async function windowing() {
  return import("../src/lib/window.js");
}

describe("timelineWindow", () => {
  it("draws a viewport's worth of a 140,000-row list, not 140,000 rows", async () => {
    const { timelineWindow, TIMELINE_ROW_HEIGHT, TIMELINE_OVERSCAN } = await windowing();
    // A 900 px viewport shows ~38 rows of 24 px; the window adds overscan on both
    // sides. The old view put 140,000 rows in the document here.
    const view = timelineWindow({ rowCount: 140_000, scrollTop: 0, viewportHeight: 900 });
    const drawn = view.end - view.start;
    expect(view.start).toBe(0);
    expect(drawn).toBeGreaterThanOrEqual(Math.ceil(900 / TIMELINE_ROW_HEIGHT));
    expect(drawn).toBeLessThanOrEqual(Math.ceil(900 / TIMELINE_ROW_HEIGHT) + 1 + 2 * TIMELINE_OVERSCAN);
    expect(drawn).toBeLessThan(60);
    // The scrollbar still describes every row: a spacer that only covered the
    // drawn slice would truncate the trace to one screenful.
    expect(view.totalHeight).toBe(140_000 * TIMELINE_ROW_HEIGHT);
  });

  it("moves the window with the scroll and keeps one row's height of overlap", async () => {
    const { timelineWindow, TIMELINE_ROW_HEIGHT, TIMELINE_OVERSCAN } = await windowing();
    const at = (scrollTop: number) => timelineWindow({ rowCount: 10_000, scrollTop, viewportHeight: 600 });
    const top = at(0);
    const middle = at(50_000);
    const bottom = at(10_000 * TIMELINE_ROW_HEIGHT); // past the end: clamped
    expect(middle.start).toBeGreaterThan(top.start);
    // Offset is the row's real place in the list, which is what positions it.
    expect(middle.offsetY).toBe(middle.start * TIMELINE_ROW_HEIGHT);
    // Overscan means a scroll never shows an undrawn band: the drawn slice
    // starts a few rows above the first visible one and ends a few below.
    expect(middle.start).toBe(Math.floor(50_000 / TIMELINE_ROW_HEIGHT) - TIMELINE_OVERSCAN);
    // Clamped to the real scroll range: the last page must draw rows and end at
    // the last one, not run past it or draw nothing.
    expect(bottom.end).toBe(10_000);
    expect(bottom.start).toBeLessThanOrEqual(10_000 - Math.ceil(600 / TIMELINE_ROW_HEIGHT));
    expect(bottom.start).toBeGreaterThanOrEqual(
      10_000 - Math.ceil(600 / TIMELINE_ROW_HEIGHT) - 2 * TIMELINE_OVERSCAN,
    );
  });

  it("refuses to draw nothing for a negative or unknown scroll offset", async () => {
    const { timelineWindow } = await windowing();
    // Rubber-band scrolling reports transient negatives, and a server render has
    // no measured height at all: both must fall back to the top of the list.
    for (const input of [
      { rowCount: 100, scrollTop: -40, viewportHeight: 500 },
      { rowCount: 100, scrollTop: Number.NaN, viewportHeight: 500 },
      { rowCount: 100, scrollTop: 0, viewportHeight: Number.NaN },
    ]) {
      const view = timelineWindow(input);
      expect(view.start).toBe(0);
      expect(view.end).toBeGreaterThan(0);
    }
    expect(timelineWindow({ rowCount: 0, scrollTop: 0, viewportHeight: 500 })).toEqual({
      start: 0,
      end: 0,
      offsetY: 0,
      totalHeight: 0,
    });
  });
});

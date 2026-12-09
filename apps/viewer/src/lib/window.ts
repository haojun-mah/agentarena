/**
 * Which rows of a fixed-height list are inside the scroll viewport.
 *
 * The timeline draws one row per span and a span list is unbounded: the server's
 * 32 MiB body cap admits ~140,000 spans and `loadSessionTrace` has no cap at all.
 * Rendering every row costs DOM, not just time — measured in Chrome on this host,
 * opening a 140,000-span trace grew the DOM to 1,130,015 nodes with a 398 MB heap
 * and killed the renderer before the first paint. Windowing is the fix: the row
 * container keeps the full height (so the scrollbar and the axis still describe
 * the whole trace), while only the rows the viewport can show are in the DOM.
 *
 * The arithmetic is kept here, out of the component, because it is the part that
 * can be wrong in ways a screenshot will not show: an off-by-one leaves a blank
 * band while scrolling, and a wrong `totalHeight` silently truncates the trace.
 *
 * All inputs are clamped: a negative or non-finite scroll offset (a browser does
 * report transient negatives during rubber-band scrolling) must not produce a
 * negative index, and an unknown viewport height (server rendering, before the
 * element is measured) must fall back to drawing something rather than nothing.
 */

/** Height of one timeline row, in px. The view sets this inline from here so CSS cannot drift from the math. */
export const TIMELINE_ROW_HEIGHT = 24;

/** Rows drawn beyond the viewport on each side, so a scroll does not show a blank band mid-frame. */
export const TIMELINE_OVERSCAN = 6;

export interface RowWindow {
  /** First row to render, inclusive. */
  start: number;
  /** Last row to render, exclusive. */
  end: number;
  /** Distance from the top of the list to the first rendered row, in px. */
  offsetY: number;
  /** Height of the whole list, in px: what the scrollbar describes. */
  totalHeight: number;
}

export interface RowWindowInput {
  rowCount: number;
  scrollTop: number;
  viewportHeight: number;
  rowHeight?: number;
  overscan?: number;
}

const finite = (value: number, fallback: number): number =>
  Number.isFinite(value) ? value : fallback;

export function timelineWindow(input: RowWindowInput): RowWindow {
  const rowHeight = Math.max(1, Math.round(finite(input.rowHeight ?? TIMELINE_ROW_HEIGHT, TIMELINE_ROW_HEIGHT)));
  const overscan = Math.max(0, Math.round(finite(input.overscan ?? TIMELINE_OVERSCAN, TIMELINE_OVERSCAN)));
  const rowCount = Math.max(0, Math.floor(finite(input.rowCount, 0)));
  const totalHeight = rowCount * rowHeight;
  if (rowCount === 0) return { start: 0, end: 0, offsetY: 0, totalHeight: 0 };

  const viewportHeight = Math.max(0, finite(input.viewportHeight, 0));
  // Clamp the offset to the real scroll range: past the end a browser keeps
  // reporting larger values in some engines, and that would push `start` past
  // the last row and render nothing at the bottom of the list.
  const maxScroll = Math.max(0, totalHeight - viewportHeight);
  const scrollTop = Math.min(Math.max(0, finite(input.scrollTop, 0)), maxScroll);

  const first = Math.floor(scrollTop / rowHeight);
  const visible = Math.ceil(viewportHeight / rowHeight) + 1;
  const start = Math.max(0, first - overscan);
  const end = Math.min(rowCount, first + visible + overscan);
  return { start, end, offsetY: start * rowHeight, totalHeight };
}

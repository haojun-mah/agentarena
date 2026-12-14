import { useMemo, useState } from "react";
import type { SpanKind, Trace } from "@agentarena/schema";
import { buildTurnRows, groupByTurn, maxChainDepth, turnTotals, type TurnRow } from "@agentarena/schema";
import { formatDuration, KIND_COLOR } from "../lib/format.js";
import { hoverSpan, selectSpan, useViewerSelector } from "../lib/index.js";

/**
 * Turns view: the same spans, projected onto (turn, step, parallel tool calls).
 *
 * The tree view indents `parentId`, which is faithful to the control flow but
 * makes a long run unreadable — a real pi session here is a 1,206-deep chain, so
 * the transcript indents off the right edge. This projection bounds depth at 2:
 * a turn is one user prompt, a step is one assistant message and the tools it
 * issued, and tool calls that ran at the same time share a step rather than
 * nesting under each other.
 *
 * Rows are grouped by turn and collapsed by default past the first, because the
 * useful question at this altitude is "what did it do for this prompt", not
 * "what is on row 900".
 */

const KIND_FOR_ROW: Record<TurnRow["kind"], SpanKind> = {
  turn: "message",
  step: "llm",
  tool: "tool",
};

/**
 * Rows rendered per group before the rest are summarised.
 *
 * A single prompt that drove a 20k-span session is one group; mapping it into
 * JSX is a multi-second main-thread stall on the first frame. The cap keeps the
 * pane responsive and the footer says what is hidden, so the truncation is
 * visible rather than a lie about how much ran.
 */
const MAX_ROWS_PER_TURN = 500;

export function TurnsView({ trace }: { trace: Trace }) {
  const selectedId = useViewerSelector((s) => s.selectedId);
  const hoveredId = useViewerSelector((s) => s.hoveredId);

  const rows = useMemo(() => buildTurnRows(trace.spans), [trace.spans]);
  const totals = useMemo(() => turnTotals(rows), [rows]);
  const groups = useMemo(() => groupByTurn(rows), [rows]);
  const chain = useMemo(() => maxChainDepth(trace), [trace]);

  // The last turn is the interesting one; older turns start folded, but the
  // newest stays open so opening a live session shows what just happened.
  const [collapsed, setCollapsed] = useState<Set<string>>(() => {
    const initial = new Set<string>();
    for (const group of groups.slice(0, -1)) initial.add(group.turn.id);
    return initial;
  });

  if (rows.length === 0) {
    return (
      <div className="empty">
        <div className="empty-title">No turns</div>
        <div className="empty-hint">This trace has no spans to project.</div>
      </div>
    );
  }

  const toggle = (id: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div className="tree">
      <div className="turns-summary">
        <span className="turns-stat">
          <span className="turns-stat-value">{totals.turns}</span>
          <span className="turns-stat-label">{totals.turns === 1 ? "turn" : "turns"}</span>
        </span>
        <span className="turns-stat">
          <span className="turns-stat-value">{totals.steps}</span>
          <span className="turns-stat-label">{totals.steps === 1 ? "step" : "steps"}</span>
        </span>
        <span className="turns-stat">
          <span className="turns-stat-value">{totals.tools}</span>
          <span className="turns-stat-label">
            {totals.tools === 1 ? "tool" : "tools"}
            {totals.parallelTools > 0 ? ` (${totals.parallelTools} in parallel)` : ""}
          </span>
        </span>
        <span className="turns-stat">
          <span className="turns-stat-value">{formatDuration(totals.stepMs)}</span>
          <span className="turns-stat-label">in steps</span>
        </span>
        {chain > 8 ? (
          <span className="turns-note" style={{ textAlign: "right" }}>parentId chain {chain} deep</span>
        ) : null}
      </div>
      {groups.map(({ turn, rows: children }) => (
        <section key={turn.id}>
          <div
            className={`tree-row${turn.id === selectedId ? " selected" : ""}${
              hoveredId !== null && hoveredId !== turn.id && turn.id !== selectedId ? " dimmed" : ""
            }`}
            style={{ ["--node-kind" as string]: KIND_COLOR.message, fontWeight: 600 }}
            onClick={() => selectSpan(turn.id)}
            onMouseEnter={() => hoverSpan(turn.id)}
            onMouseLeave={() => hoverSpan(null)}
          >
            <button
              type="button"
              className="tree-caret tree-toggle"
              aria-expanded={!collapsed.has(turn.id)}
              aria-label={`${collapsed.has(turn.id) ? "Expand" : "Collapse"} turn ${turn.turn}`}
              onClick={(event) => {
                event.stopPropagation();
                toggle(turn.id);
              }}
            >
              <svg
                viewBox="0 0 8 8"
                width="8"
                height="8"
                aria-hidden="true"
                className={`tree-chevron${collapsed.has(turn.id) ? "" : " open"}`}
              >
                <path d="M2.5 0.8 L5.8 4 L2.5 7.2" fill="none" stroke="currentColor" strokeWidth="1.3" />
              </svg>
            </button>
            <span className="tree-kind">turn {turn.turn}</span>
            <span className="tree-name" title={turn.label}>
              {turn.label}
            </span>
            {collapsed.has(turn.id) && turn.children > 0 ? (
              <span className="tree-meta">+{turn.children}</span>
            ) : null}
          </div>
          {collapsed.has(turn.id)
            ? null
            : children.slice(0, MAX_ROWS_PER_TURN).map((row) => (
                <div
                  key={row.id}
                  className={`tree-row${row.id === selectedId ? " selected" : ""}${
                    hoveredId !== null && hoveredId !== row.id && row.id !== selectedId ? " dimmed" : ""
                  }`}
                  style={{
                    paddingLeft: 8 + row.depth * 14,
                    ["--node-kind" as string]: KIND_COLOR[KIND_FOR_ROW[row.kind]],
                  }}
                  onClick={() => selectSpan(row.id)}
                  onMouseEnter={() => hoverSpan(row.id)}
                  onMouseLeave={() => hoverSpan(null)}
                >
                  <span className="tree-caret">·</span>
                  <span className="tree-kind">
                    {row.kind === "step" ? `step ${row.step}` : "tool"}
                  </span>
                  <span className="tree-name" title={row.label}>
                    {row.label}
                  </span>
                  {row.parallel ? <span className="tree-meta">‖</span> : null}
                  {!row.ok ? <span className="tree-tag">err</span> : null}
                  {row.kind === "step" && row.children > 0 ? (
                    <span className="tree-meta">{row.children} tools</span>
                  ) : null}
                  <span className="tree-meta">{formatDuration(row.durationMs)}</span>
                </div>
              ))}
          {!collapsed.has(turn.id) && children.length > MAX_ROWS_PER_TURN ? (
            <div className="tree-row turns-more">
              <span className="tree-caret">·</span>
              <span className="tree-meta">
                showing {MAX_ROWS_PER_TURN} of {children.length} rows
              </span>
            </div>
          ) : null}
        </section>
      ))}
    </div>
  );
}

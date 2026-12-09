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
        <div className="empty-hint">This trace has no user prompts to project.</div>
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
        {totals.turns} turns · {totals.steps} steps · {totals.tools} tools
        {totals.parallelTools > 0 ? ` (${totals.parallelTools} parallel)` : ""} ·{" "}
        {formatDuration(totals.stepMs)} in steps
        {chain > 8 ? <span className="turns-note"> · parentId chain {chain} deep</span> : null}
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
            <span
              className="tree-caret"
              onClick={(event) => {
                event.stopPropagation();
                toggle(turn.id);
              }}
              style={{ cursor: "pointer" }}
            >
              {collapsed.has(turn.id) ? "▶" : "▼"}
            </span>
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
            : children.map((row) => (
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
                  {!row.ok ? <span className="tree-meta" style={{ color: "var(--err)" }}>err</span> : null}
                  {row.kind === "step" && row.children > 0 ? (
                    <span className="tree-meta">{row.children} tools</span>
                  ) : null}
                  <span className="tree-meta">{formatDuration(row.durationMs)}</span>
                </div>
              ))}
        </section>
      ))}
    </div>
  );
}

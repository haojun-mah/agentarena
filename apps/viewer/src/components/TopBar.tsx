import { useState } from "react";
import type { Trace } from "@agentarena/schema";
import { formatCost, formatDuration, formatTokens } from "../lib/format.js";
import { setView, useViewerStore, type ViewerState } from "../lib/index.js";

const THEME_STORAGE = "arena.theme";

/**
 * Top bar: identity of the open trace, its headline numbers, and the view switch.
 * Numbers here are the ones an operator actually triages on: duration, LLM calls,
 * tool calls, errors, tokens, cost.
 */
export function TopBar({ trace }: { trace: Trace | null }) {
  const view = useViewerStore().view;
  const [theme, setTheme] = useState(() =>
    document.documentElement.dataset.theme || "light",
  );
  // The label names where the click takes you, not where you are: a switch that
  // reads LIGHT while the page is light is a label, not a control.
  const nextTheme = theme === "dark" ? "light" : "dark";
  const serverOnline = useViewerStore().serverOnline;

  function toggleTheme() {
    const next = theme === "dark" ? "light" : "dark";
    try {
      document.documentElement.dataset.theme = next;
      localStorage.setItem(THEME_STORAGE, next);
    } catch {
      // Private mode or storage disabled: the attribute still flips, we just
      // cannot persist it. The button and document already reflect the new theme.
    }
    setTheme(next);
  }

  return (
    <header className="topbar">
      <div className="brand">
        <span>agentarena</span>
      </div>

      <div className="topbar-sep" />

      <span
        className="pill"
        title={serverOnline ? "Trace server reachable" : "Trace server unreachable"}
      >
        <span className={`status-dot ${serverOnline ? "online" : "offline"}`} />
        {serverOnline ? "server" : "offline"}
      </span>

      {trace ? (
        <>
          <span className="trace-title" title={trace.name}>
            {trace.name}
          </span>
          <span className="pill">{trace.source.harness}</span>
        </>
      ) : (
        <span className="trace-title" style={{ color: "var(--ink-faint)" }}>
          no trace open
        </span>
      )}

      <div className="topbar-spacer" />

      {trace ? (
        <div className="stat-row">
          <Stat label="span" value={formatDuration(trace.totals.durationMs)} />
          <Stat label="llm" value={String(trace.totals.llmCalls)} />
          <Stat label="tools" value={String(trace.totals.toolCalls)} />
          <Stat
            label="err"
            value={String(trace.totals.errors)}
            tone={trace.totals.errors > 0 ? "err" : undefined}
          />
          <Stat label="tok" value={formatTokens(trace.totals.totalTokens)} />
          <Stat label="cost" value={formatCost(trace.totals.cost)} />
        </div>
      ) : null}

      <div className="topbar-sep" />

      <div className="segmented">
        {(["graph", "timeline", "tree", "turns"] as const).map((candidate) => (
          <button
            key={candidate}
            className={view === candidate ? "active" : ""}
            onClick={() => setView(candidate as ViewerState["view"])}
          >
            {candidate}
          </button>
        ))}
      </div>

      <button
        className="theme-toggle"
        aria-label={`Switch to ${nextTheme} theme`}
        aria-pressed={theme === "dark"}
        onClick={toggleTheme}
      >
        {nextTheme.toUpperCase()}
      </button>
    </header>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: "err" }) {
  return (
    <span className="stat">
      <span className={tone === "err" ? "stat-value is-err" : "stat-value"}>{value}</span>
      <span className="stat-label">{label}</span>
    </span>
  );
}

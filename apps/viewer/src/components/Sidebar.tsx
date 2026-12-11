import { useMemo } from "react";
import type { Trace } from "@agentarena/schema";
import { formatDateTime, formatDuration } from "../lib/format.js";
import {
  openRun,
  openSession,
  useViewerStore,
  type RunSummary,
  type SessionFileInfo,
} from "../lib/index.js";

/**
 * Left rail: saved runs (arena/live captures) and pi session files. Both feed
 * the same trace pipeline, which is the point — one viewer, two sources.
 */
export function Sidebar({ trace }: { trace: Trace | null }) {
  const runs = useViewerStore().runs;
  const sessions = useViewerStore().sessions;
  const loading = useViewerStore().loading;

  const sessionGroups = useMemo(() => groupByProject(sessions), [sessions]);

  return (
    <nav className="sidebar">
      <div className="sidebar-section">
        <div className="section-head">
          <span>Runs</span>
          <span className="count-chip">{runs.length}</span>
        </div>
        <div className="list">
          {loading && runs.length === 0 ? (
            <div style={{ display: "flex", gap: 8, padding: 10, color: "var(--text-faint)" }}>
              <div className="spinner" /> loading…
            </div>
          ) : null}
          {!loading && runs.length === 0 ? (
            <div style={{ padding: "8px 10px", color: "var(--text-faint)", fontSize: 11.5, lineHeight: 1.5 }}>
              No saved runs yet. Live captures and arena runs land here.
            </div>
          ) : null}
          {runs.map((run) => (
            <RunItem key={run.id} run={run} active={trace?.id === run.id} />
          ))}
        </div>
      </div>

      <div className="sidebar-section">
        <div className="section-head">
          <span>Pi sessions</span>
          <span className="count-chip">{sessions.length}</span>
        </div>
        <div className="list">
          {sessions.length === 0 ? (
            <div style={{ padding: "8px 10px", color: "var(--text-faint)", fontSize: 11.5 }}>
              No session files found under ~/.pi/agent/sessions.
            </div>
          ) : null}
          {sessionGroups.map((group) => (
            <div key={group.project} style={{ display: "flex", flexDirection: "column", gap: 2 }}>
              <div
                className="mono"
                style={{
                  fontSize: 9.5,
                  color: "var(--text-faint)",
                  padding: "6px 9px 2px",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
                title={group.cwd}
              >
                {group.cwd}
              </div>
              {group.files.map((file) => (
                <SessionItem
                  key={file.file}
                  file={file}
                  active={trace?.source?.file === file.file}
                />
              ))}
            </div>
          ))}
        </div>
      </div>
    </nav>
  );
}

function RunItem({ run, active }: { run: RunSummary; active: boolean }) {
  return (
    <button
      className={`list-item${active ? " active" : ""}`}
      onClick={() => void openRun(run.id)}
      title={run.name}
    >
      <span className="list-item-title">{run.name}</span>
      <span className="list-item-meta">
        <span>{run.harness}</span>
        <span>·</span>
        <span>{formatDuration(run.totals.durationMs)}</span>
        <span>·</span>
        <span>{run.totals.spanCount} spans</span>
        {run.totals.errors > 0 ? (
          <>
            <span>·</span>
            <span style={{ color: "var(--err)" }}>{run.totals.errors} err</span>
          </>
        ) : null}
      </span>
    </button>
  );
}

function SessionItem({ file, active }: { file: SessionFileInfo; active: boolean }) {
  return (
    <button
      className={`list-item${active ? " active" : ""}`}
      onClick={() => void openSession(file.file)}
      title={file.file}
    >
      <span className="list-item-title">{shortSessionLabel(file)}</span>
      <span className="list-item-meta">
        <span>{formatDateTime(file.mtimeMs)}</span>
        <span>·</span>
        <span>{formatBytesShort(file.sizeBytes)}</span>
      </span>
    </button>
  );
}

function shortSessionLabel(file: SessionFileInfo): string {
  // Filenames look like `2026-11-28T10-56-02-419Z_01a221cc-3b72-....jsonl`
  const stamp = file.sessionId.split("_")[0] ?? file.sessionId;
  return stamp.replace("T", " ").replace(/-(\d\d)-/g, ":$1:").replace(/-(\d\d\d)Z$/, ".$1Z");
}

function formatBytesShort(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}K`;
  return `${(bytes / 1024 / 1024).toFixed(1)}M`;
}

/**
 * Label for a project group: the path the session header recorded, else the
 * directory-name decode. The decode cannot represent a `-` in a path, so for a
 * directory like `.../small-fish-delegate` it produced `.../small/fish/delegate`
 * -- a path that does not exist, shown as if it were the project's location.
 */
function sessionCwdLabel(file: SessionFileInfo): string {
  return file.cwd ?? file.cwdGuess;
}

function groupByProject(
  files: SessionFileInfo[],
): Array<{ project: string; cwd: string; files: SessionFileInfo[] }> {
  const groups = new Map<string, { project: string; cwd: string; files: SessionFileInfo[] }>();
  for (const file of files) {
    const existing = groups.get(file.project);
    if (existing) {
      existing.files.push(file);
    } else {
      groups.set(file.project, { project: file.project, cwd: sessionCwdLabel(file), files: [file] });
    }
  }
  return [...groups.values()].slice(0, 12);
}

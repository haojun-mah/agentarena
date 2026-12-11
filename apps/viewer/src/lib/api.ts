import type { Trace } from "@agentarena/schema";
import { create } from "./store.js";

/**
 * Data layer for the viewer: talks to the trace server when it is reachable and
 * falls back to "no server" so the app still renders a helpful empty state
 * instead of a blank page.
 */

export interface RunSummary {
  id: string;
  name: string;
  harness: string;
  startedAt: number;
  endedAt: number | null;
  totals: Trace["totals"];
}

export interface SessionFileInfo {
  file: string;
  project: string;
  /** Lossy decode of the project directory name; wrong for any path with a `-`. */
  cwdGuess: string;
  /** cwd the session header recorded, when the server read it. */
  cwd?: string | null;
  sessionId: string;
  mtimeMs: number;
  sizeBytes: number;
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  if (!response.ok) {
    let detail = response.statusText;
    try {
      const body = (await response.json()) as { error?: string; message?: string };
      detail = body.message ?? body.error ?? detail;
    } catch {
      /* non-JSON error body */
    }
    throw new ApiError(detail, response.status);
  }
  return (await response.json()) as T;
}

export const api = {
  health: () => request<{ ok: boolean; dataDir: string; liveRuns: number }>("/api/health"),
  listRuns: () => request<{ runs: RunSummary[] }>("/api/runs").then((r) => r.runs),
  getRun: (id: string) => request<{ trace: Trace }>(`/api/runs/${encodeURIComponent(id)}`).then((r) => r.trace),
  deleteRun: (id: string) =>
    request<{ deleted: string }>(`/api/runs/${encodeURIComponent(id)}`, { method: "DELETE" }),
  listSessions: () =>
    request<{ root: string | null; sessions: SessionFileInfo[] }>("/api/sessions").then((r) => r.sessions),
  loadSession: (file: string) =>
    request<{ trace: Trace }>("/api/sessions/load", {
      method: "POST",
      body: JSON.stringify({ file }),
    }).then((r) => r.trace),
};

/** Subscribe to server-sent events; returns an unsubscribe function. */
export function subscribe(handler: (event: unknown) => void): () => void {
  const source = new EventSource("/api/events");
  source.onmessage = (message) => {
    try {
      handler(JSON.parse(message.data as string));
    } catch {
      /* ignore malformed frames */
    }
  };
  return () => source.close();
}

// --- viewer state ----------------------------------------------------------

export interface ViewerState {
  trace: Trace | null;
  runs: RunSummary[];
  sessions: SessionFileInfo[];
  selectedId: string | null;
  hoveredId: string | null;
  loading: boolean;
  error: string | null;
  serverOnline: boolean;
  view: "graph" | "timeline" | "tree" | "turns";
}

export const viewerStore = create<ViewerState>({
  trace: null,
  runs: [],
  sessions: [],
  selectedId: null,
  hoveredId: null,
  loading: false,
  error: null,
  serverOnline: false,
  view: "graph",
});

export function selectSpan(id: string | null): void {
  viewerStore.update((state) => ({ ...state, selectedId: id }));
}

export function hoverSpan(id: string | null): void {
  viewerStore.update((state) => ({ ...state, hoveredId: id }));
}

export function setView(view: ViewerState["view"]): void {
  viewerStore.update((state) => ({ ...state, view }));
}

export async function bootstrap(): Promise<void> {
  viewerStore.update((state) => ({ ...state, loading: true, error: null }));
  try {
    await api.health();
    const [runs, sessions] = await Promise.all([api.listRuns(), api.listSessions()]);
    viewerStore.update((state) => ({
      ...state,
      runs,
      sessions,
      serverOnline: true,
      loading: false,
    }));
    if (runs.length > 0 && !viewerStore.get().trace) {
      await openRun(runs[0]!.id);
    }
  } catch (error) {
    viewerStore.update((state) => ({
      ...state,
      serverOnline: false,
      loading: false,
      error:
        error instanceof ApiError
          ? `Server responded ${error.status}: ${error.message}`
          : "Trace server unreachable. Run `agentarena serve` and reload.",
    }));
  }
}

/**
 * Large traces are deep chains: 300 nodes stacked vertically is legible only at
 * an unreadable zoom. Default those to the timeline, where dense runs read best,
 * and keep the graph for traces small enough to actually look at.
 */
export const LARGE_TRACE_SPANS = 120;

export function defaultViewFor(trace: Trace): ViewerState["view"] {
  return trace.spans.length > LARGE_TRACE_SPANS ? "timeline" : "graph";
}

export async function openRun(id: string): Promise<void> {
  viewerStore.update((state) => ({ ...state, loading: true, error: null }));
  try {
    const trace = await api.getRun(id);
    viewerStore.update((state) => ({
      ...state,
      trace,
      loading: false,
      view: defaultViewFor(trace),
      selectedId: trace.spans.find((s) => s.parentId === null)?.id ?? null,
    }));
  } catch (error) {
    viewerStore.update((state) => ({
      ...state,
      loading: false,
      error: error instanceof Error ? error.message : "Could not load run",
    }));
  }
}

export async function openSession(file: string): Promise<void> {
  viewerStore.update((state) => ({ ...state, loading: true, error: null }));
  try {
    const trace = await api.loadSession(file);
    viewerStore.update((state) => ({
      ...state,
      trace,
      loading: false,
      view: defaultViewFor(trace),
      selectedId: trace.spans.find((s) => s.parentId === null)?.id ?? null,
    }));
  } catch (error) {
    viewerStore.update((state) => ({
      ...state,
      loading: false,
      error: error instanceof Error ? error.message : "Could not load session",
    }));
  }
}

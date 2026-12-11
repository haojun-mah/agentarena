import { useEffect } from "react";
import { api, bootstrap, viewerStore, subscribe, useViewerStore } from "./lib/index.js";
import { TopBar } from "./components/TopBar.js";
import { Sidebar } from "./components/Sidebar.js";
import { GraphView } from "./components/GraphView.js";
import { TimelineView } from "./components/TimelineView.js";
import { TreeView } from "./components/TreeView.js";
import { TurnsView } from "./components/TurnsView.js";
import { DetailPanel } from "./components/DetailPanel.js";

/**
 * App shell: top bar, source rail, view canvas, detail panel.
 *
 * Selection state lives in one store, so clicking a node in the graph highlights
 * the same span in the timeline, tree, and detail panel. Sharing selection
 * across three projections of the same data is the core affordance.
 */
export function App() {
  const { trace, view, error, loading, selectedId } = useViewerStore();

  useEffect(() => {
    void bootstrap();
    const unsubscribe = subscribe((event) => {
      const typed = event as { type?: string };
      if (typed.type === "run_started" || typed.type === "run_finished" || typed.type === "run_saved") {
        // Refresh the run list only; trace reloads stay explicit so a live run
        // cannot swap the graph out from under whoever is reading it.
        void api.listRuns().then((runs) => {
          viewerStore.update((state) => ({ ...state, runs }));
        });
      }
    });
    return unsubscribe;
  }, []);

  return (
    <div className="app">
      <TopBar trace={trace} />
      {error ? (
        <div className="banner error">
          <span>⚠</span>
          <span>{error}</span>
        </div>
      ) : null}
      <div className={`main${selectedId ? "" : " no-detail"}`}>
        <Sidebar trace={trace} />
        <div className="canvas-wrap">
          {trace ? (
            <>
              <div className="canvas-body">
                {view === "graph" ? <GraphView trace={trace} /> : null}
                {view === "timeline" ? <TimelineView trace={trace} /> : null}
                {view === "tree" ? <TreeView trace={trace} /> : null}
                {view === "turns" ? <TurnsView trace={trace} /> : null}
              </div>
            </>
          ) : (
            <div className="empty">
              {loading ? (
                <>
                  <div className="spinner" />
                  <div className="empty-title">Loading traces…</div>
                </>
              ) : (
                <>
                  <div className="empty-mark">🕸️</div>
                  <div className="empty-title">No trace open</div>
                  <div className="empty-hint">
                    Pick a run or a pi session from the left. If both lists are empty, start the server
                    with <code>agentarena serve</code> in your project, then reload.
                  </div>
                </>
              )}
            </div>
          )}
        </div>
        {selectedId ? <DetailPanel trace={trace!} /> : null}
      </div>
    </div>
  );
}

import { useSyncExternalStore } from "react";
import { viewerStore, type ViewerState } from "./api.js";

export function useViewerStore(): ViewerState {
  return useSyncExternalStore(viewerStore.subscribe, viewerStore.get, viewerStore.get);
}

/** Select a slice; re-renders only when that slice's identity changes. */
export function useViewerSelector<T>(selector: (state: ViewerState) => T): T {
  return useSyncExternalStore(
    viewerStore.subscribe,
    () => selector(viewerStore.get()),
    () => selector(viewerStore.get()),
  );
}

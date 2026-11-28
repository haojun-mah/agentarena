/**
 * Minimal external store (useSyncExternalStore-compatible). The viewer keeps all
 * state in one object so graph, timeline and detail panels cannot disagree about
 * what is selected — that shared-selection behaviour is the single most useful
 * thing a trace viewer can do.
 */

export interface Store<T> {
  get: () => T;
  set: (next: T) => void;
  update: (fn: (state: T) => T) => void;
  subscribe: (listener: () => void) => () => void;
}

export function create<T>(initial: T): Store<T> {
  let state = initial;
  const listeners = new Set<() => void>();

  return {
    get: () => state,
    set: (next) => {
      if (Object.is(next, state)) return;
      state = next;
      for (const listener of listeners) listener();
    },
    update: (fn) => {
      const next = fn(state);
      if (Object.is(next, state)) return;
      state = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

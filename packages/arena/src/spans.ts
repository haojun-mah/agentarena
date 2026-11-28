import type { Span, SpanKind, SpanStatus } from "@agentarena/schema";

/**
 * Turns a graph run into spans.
 *
 * The runner emits through a sink rather than returning spans at the end, so a
 * run can be watched while it happens: the CLI sink POSTs to the live-ingest
 * endpoint, which is the same path the viewer already renders. That is the
 * whole point of the arena — a loop you composed and a loop that ran are the
 * same data.
 */
export interface RunSink {
  open(span: Span): void;
  close(id: string, patch?: { status?: SpanStatus; end?: number; attributes?: Record<string, unknown> }): void;
  /** Set when the sink can accept a run mid-flight (live mode). */
  readonly live?: boolean;
}

/** Accumulates spans in memory. Used by tests and by non-live runs. */
export function memorySink(): RunSink & { spans: Span[] } {
  const spans: Span[] = [];
  const byId = new Map<string, Span>();
  return {
    spans,
    live: false,
    open(span) {
      spans.push(span);
      byId.set(span.id, span);
    },
    close(id, patch) {
      const span = byId.get(id);
      if (!span) throw new Error(`memorySink: cannot close unknown span ${id}`);
      if (patch?.end !== undefined) span.end = patch.end;
      if (patch?.status !== undefined) span.status = patch.status;
      if (patch?.attributes) span.attributes = { ...span.attributes, ...patch.attributes };
      if (span.end === null) span.end = Date.now();
    },
  };
}

export interface SpanInit {
  parentId: string | null;
  kind: SpanKind;
  name: string;
  attributes?: Record<string, unknown>;
  model?: string;
  provider?: string;
}

/** Creates spans stamped with the run's trace id and arena node attribution. */
export class SpanRecorder {
  readonly traceId: string;
  private readonly sink: RunSink;
  private counter = 0;

  constructor(traceId: string, sink: RunSink) {
    this.traceId = traceId;
    this.sink = sink;
  }

  start(init: SpanInit): { id: string; startedAt: number } {
    this.counter += 1;
    const id = `${init.kind}-${this.counter}`;
    const startedAt = Date.now();
    this.sink.open({
      id,
      traceId: this.traceId,
      parentId: init.parentId,
      kind: init.kind,
      name: init.name,
      start: startedAt,
      end: null,
      status: "running",
      ...(init.attributes ? { attributes: init.attributes } : {}),
      ...(init.model ? { model: init.model } : {}),
      ...(init.provider ? { provider: init.provider } : {}),
    });
    return { id, startedAt };
  }

  /** Convenience for one-shot spans (a step that has no work in flight). */
  record(
    init: SpanInit,
    patch: { status?: SpanStatus; attributes?: Record<string, unknown>; errorMessage?: string } = {},
  ): string {
    const { id } = this.start(init);
    this.sink.close(id, {
      end: Date.now(),
      status: patch.status ?? "ok",
      ...(patch.attributes ? { attributes: patch.attributes } : {}),
    });
    return id;
  }

  finish(id: string, status: SpanStatus = "ok", attributes?: Record<string, unknown>): void {
    this.sink.close(id, { end: Date.now(), status, ...(attributes ? { attributes } : {}) });
  }

  fail(id: string, error: unknown): void {
    this.sink.close(id, {
      end: Date.now(),
      status: "error",
      attributes: { error: error instanceof Error ? error.message : String(error) },
    });
  }
}

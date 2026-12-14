import { memo } from "react";
import { Handle, Position, type NodeProps, type Node } from "@xyflow/react";
import type { Span } from "@agentarena/schema";
import { KIND_LABEL, formatDuration, formatTokens, spanPreview, spanDuration } from "../lib/format.js";

/**
 * One span in the graph. Rendered as a compact card: kind + name on top, a two
 * line preview, and a footer with duration/tokens. Colour encodes kind through
 * the `--node-kind` custom property, so all variants share one CSS rule.
 */

export type SpanNodeData = {
  span: Span;
  depth: number;
};

export type TraceNode = Node<SpanNodeData, "trace">;

function kindColor(kind: Span["kind"]): string {
  return `var(--kind-${kind})`;
}

function TraceNodeComponent({ data, selected }: NodeProps<TraceNode>) {
  const { span } = data;
  const duration = spanDuration(span);
  const preview = spanPreview(span);

  return (
    <div
      className={`node${selected ? " selected" : ""}`}
      style={{ ["--node-kind" as string]: kindColor(span.kind) }}
      title={`${KIND_LABEL[span.kind]} · ${span.name}`}
    >
      <span className="node-bar" />
      <Handle type="target" position={Position.Top} style={{ opacity: 0 }} />
      <div className="node-top">
        <span className="node-kind">{KIND_LABEL[span.kind]}</span>
        <span className="node-name">{span.name}</span>
      </div>
      {preview ? <div className="node-preview">{preview}</div> : <div className="node-preview" />}
      <div className="node-foot">
        <span className={`node-dot ${statusClass(span)}`} />
        <span>{formatDuration(duration)}</span>
        {span.usage?.totalTokens ? <span>· {formatTokens(span.usage.totalTokens)} tok</span> : null}
        {span.status === "error" ? <span className="node-tag">error</span> : null}
      </div>
      <Handle type="source" position={Position.Bottom} style={{ opacity: 0 }} />
    </div>
  );
}

function statusClass(span: Span): string {
  if (span.status === "error") return "error";
  if (span.status === "running" || span.end === null) return "running";
  return "ok";
}

export const TraceNodeView = memo(TraceNodeComponent);

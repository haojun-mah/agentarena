import { useMemo, useState } from "react";
import type { Trace } from "@agentarena/schema";
import { buildForest, type SpanNode } from "@agentarena/schema";
import { formatDuration, KIND_COLOR, KIND_LABEL, spanDuration, spanPreview } from "../lib/format.js";
import { hoverSpan, selectSpan, useViewerSelector } from "../lib/index.js";

/**
 * Collapsible span tree. This is the "transcript" view: nesting is parentage,
 * which is what an agent's actual control flow looks like. Collapsed branches
 * show a span count so a 200-span run stays navigable.
 */

export function TreeView({ trace }: { trace: Trace }) {
  const selectedId = useViewerSelector((s) => s.selectedId);
  const hoveredId = useViewerSelector((s) => s.hoveredId);
  const forest = useMemo(() => buildForest(trace.spans), [trace.spans]);

  const [collapsed, setCollapsed] = useState<Set<string>>(() => {
    // Auto-collapse thinking/custom noise so the first look is control flow.
    const initial = new Set<string>();
    const walk = (nodes: SpanNode[]) => {
      for (const node of nodes) {
        if (node.span.kind === "thinking" && node.children.length > 0) initial.add(node.span.id);
        walk(node.children);
      }
    };
    walk(forest);
    return initial;
  });

  if (forest.length === 0) {
    return <div className="empty"><div className="empty-title">No spans</div></div>;
  }

  const toggle = (id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const countDescendants = (node: SpanNode): number => {
    let n = 0;
    for (const child of node.children) n += 1 + countDescendants(child);
    return n;
  };

  return (
    <div className="tree">
      {forest.map((node) => (
        <TreeRow
          key={node.span.id}
          node={node}
          depth={0}
          collapsed={collapsed}
          onToggle={toggle}
          selectedId={selectedId}
          hoveredId={hoveredId}
          countDescendants={countDescendants}
        />
      ))}
    </div>
  );
}

interface TreeRowProps {
  node: SpanNode;
  depth: number;
  collapsed: Set<string>;
  onToggle: (id: string) => void;
  selectedId: string | null;
  hoveredId: string | null;
  countDescendants: (node: SpanNode) => number;
}

function TreeRow({
  node,
  depth,
  collapsed,
  onToggle,
  selectedId,
  hoveredId,
  countDescendants,
}: TreeRowProps) {
  const span = node.span;
  const isCollapsed = collapsed.has(span.id);
  const hasChildren = node.children.length > 0;
  const isSelected = span.id === selectedId;
  const dimmed = hoveredId !== null && hoveredId !== span.id && !isSelected;
  const hidden = hasChildren && isCollapsed ? countDescendants(node) : 0;

  return (
    <>
      <div
        className={`tree-row${isSelected ? " selected" : ""}${dimmed ? " dimmed" : ""}`}
        style={{ paddingLeft: 8 + depth * 14, ["--node-kind" as string]: KIND_COLOR[span.kind] }}
        onClick={() => selectSpan(span.id)}
        onMouseEnter={() => hoverSpan(span.id)}
        onMouseLeave={() => hoverSpan(null)}
      >
        <span className="tree-kind-mark" />
        <span
          className="tree-caret"
          onClick={(event) => {
            event.stopPropagation();
            if (hasChildren) onToggle(span.id);
          }}
          style={{ cursor: hasChildren ? "pointer" : "default" }}
        >
          {hasChildren ? (isCollapsed ? "▶" : "▼") : "·"}
        </span>
        <span className="tree-kind">{KIND_LABEL[span.kind]}</span>
        <span className="tree-name">{span.name}</span>
        {spanPreview(span) ? (
          <span className="tree-meta" style={{ maxWidth: 220, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {spanPreview(span)}
          </span>
        ) : null}
        <span className="tree-meta">{formatDuration(spanDuration(span))}</span>
        {hidden > 0 ? <span className="tree-meta">+{hidden}</span> : null}
      </div>
      {!isCollapsed &&
        node.children.map((child) => (
          <TreeRow
            key={child.span.id}
            node={child}
            depth={depth + 1}
            collapsed={collapsed}
            onToggle={onToggle}
            selectedId={selectedId}
            hoveredId={hoveredId}
            countDescendants={countDescendants}
          />
        ))}
    </>
  );
}

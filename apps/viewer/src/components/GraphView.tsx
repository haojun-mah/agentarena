import { useCallback, useEffect, useMemo, useRef } from "react";
import {
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type NodeMouseHandler,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import type { Trace } from "@agentarena/schema";
import { layoutTrace } from "../lib/layout.js";
import { KIND_COLOR } from "../lib/format.js";
import { hoverSpan, selectSpan, useViewerSelector } from "../lib/index.js";
import { TraceNodeView, type TraceNode } from "./TraceNode.js";

const nodeTypes = { trace: TraceNodeView };

function GraphInner({ trace }: { trace: Trace }) {
  const selectedId = useViewerSelector((s) => s.selectedId);
  const hoveredId = useViewerSelector((s) => s.hoveredId);
  const { fitView } = useReactFlow();
  const lastTraceId = useRef<string | null>(null);

  const { nodes, edges } = useMemo(() => layoutTrace(trace.spans), [trace.spans]);

  // Re-fit only when a different trace arrives; re-fitting on every selection
  // would yank the viewport out from under the user.
  useEffect(() => {
    if (lastTraceId.current === trace.id) return;
    lastTraceId.current = trace.id;
    const handle = window.setTimeout(() => {
      // Tall traces (hundreds of spans) would otherwise fit down to the minimum
      // zoom and render as unreadable specks; clamp so nodes stay legible and
      // the user pans instead of squinting.
      void fitView({ padding: 0.18, duration: 300, maxZoom: 1, minZoom: 0.32 });
    }, 40);
    return () => window.clearTimeout(handle);
  }, [trace.id, fitView]);

  const decorated = useMemo<TraceNode[]>(() => {
    const relevant = new Set<string>();
    if (hoveredId) {
      relevant.add(hoveredId);
      for (const edge of edges) {
        if (edge.source === hoveredId) relevant.add(edge.target);
        if (edge.target === hoveredId) relevant.add(edge.source);
      }
    }
    return nodes.map((node) => {
      const isSelected = node.id === selectedId;
      const dimmed = Boolean(hoveredId) && !relevant.has(node.id) && !isSelected;
      return {
        ...node,
        selected: isSelected,
        className: dimmed ? "dimmed" : undefined,
      } satisfies TraceNode;
    });
  }, [nodes, edges, selectedId, hoveredId]);

  const onNodeClick = useCallback<NodeMouseHandler<TraceNode>>((_, node) => {
    selectSpan(node.id);
  }, []);

  return (
    <ReactFlow
      nodes={decorated}
      edges={edges}
      nodeTypes={nodeTypes}
      onNodeClick={onNodeClick}
      onNodeMouseEnter={(_, node) => hoverSpan(node.id)}
      onNodeMouseLeave={() => hoverSpan(null)}
      nodesDraggable={false}
      nodesConnectable={false}
      elementsSelectable
      minZoom={0.25}
      maxZoom={2.5}
      fitViewOptions={{ minZoom: 0.32, maxZoom: 1, padding: 0.18 }}
      proOptions={{ hideAttribution: true }}
    >
      <Background variant={BackgroundVariant.Dots} gap={22} size={1} color="#1c242d" />
      <Controls showInteractive={false} position="bottom-left" />
      <MiniMap
        pannable
        zoomable
        position="bottom-right"
        nodeColor={(node) => {
          const span = (node.data as TraceNode["data"]).span;
          return KIND_COLOR[span.kind] ?? "#6b7d92";
        }}
        maskColor="rgba(11, 13, 16, 0.75)"
        style={{ width: 160, height: 110 }}
      />
    </ReactFlow>
  );
}

export function GraphView({ trace }: { trace: Trace }) {
  return (
    <ReactFlowProvider>
      <GraphInner trace={trace} />
    </ReactFlowProvider>
  );
}

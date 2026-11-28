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
import { layoutTrace, NODE_HEIGHT, NODE_WIDTH } from "../lib/layout.js";
import { KIND_COLOR } from "../lib/format.js";
import { hoverSpan, selectSpan, useViewerSelector } from "../lib/index.js";
import { TraceNodeView, type TraceNode } from "./TraceNode.js";

const nodeTypes = { trace: TraceNodeView };

/** Below this zoom the cards' text is unreadable; the minimap carries overview. */
const LEGIBLE_ZOOM = 0.5;

/**
 * Frame the trace at a zoom the cards can actually be read at.
 *
 * `fitView` cannot express "fit, but not below legibility": its `minZoom` makes
 * it give up and overflow, and its `maxZoom` only caps zooming IN. So compute
 * the fit ratio ourselves and, when it would land below LEGIBLE_ZOOM, set the
 * viewport directly instead of fitting to unreadable slivers.
 */
interface Framable {
  fitView: (options?: { padding?: number; duration?: number; maxZoom?: number }) => unknown;
  setViewport: (
    viewport: { x: number; y: number; zoom: number },
    options?: { duration?: number },
  ) => unknown;
}

function frameTrace(
  flow: Framable,
  bounds: { width: number; height: number; originX: number; originY: number },
): void {
  const pane = document.querySelector(".react-flow");
  const paneWidth = pane instanceof HTMLElement ? pane.clientWidth : 900;
  const paneHeight = pane instanceof HTMLElement ? pane.clientHeight : 700;
  const fitZoom = Math.min(
    (paneWidth * 0.9) / Math.max(bounds.width, 1),
    (paneHeight * 0.9) / Math.max(bounds.height, 1),
  );
  if (fitZoom >= LEGIBLE_ZOOM) {
    void flow.fitView({ padding: 0.1, duration: 300, maxZoom: 1 });
    return;
  }
  // Readable zoom, anchored on the ROOT node rather than on the graph's bounding
  // box: the root is where reading starts, and it is not necessarily at the
  // top-left of the extent.
  const zoom = LEGIBLE_ZOOM;
  void flow.setViewport(
    {
      x: paneWidth / 2 - (bounds.originX + NODE_WIDTH / 2) * zoom,
      y: 32 - bounds.originY * zoom,
      zoom,
    },
    { duration: 300 },
  );
}

function GraphInner({ trace }: { trace: Trace }) {
  const selectedId = useViewerSelector((s) => s.selectedId);
  const hoveredId = useViewerSelector((s) => s.hoveredId);
  const flow = useReactFlow();
  const lastTraceId = useRef<string | null>(null);

  // Direction follows the SHAPE of the trace. A loop with a wide parallel
  // fan-out is shallow and wide: stacking it top-to-bottom puts every sibling in
  // one horizontal row and the graph runs off both edges. Left-to-right turns
  // that row into a readable vertical list. Deep chains (agent transcripts) want
  // top-to-bottom, where depth reads as descending text.
  const direction = useMemo<"TB" | "LR">(() => {
    const children = new Map<string, number>();
    for (const span of trace.spans) {
      if (!span.parentId) continue;
      children.set(span.parentId, (children.get(span.parentId) ?? 0) + 1);
    }
    const widest = Math.max(0, ...children.values());
    return widest > 4 ? "LR" : "TB";
  }, [trace.spans]);

  const { nodes, edges } = useMemo(
    () => layoutTrace(trace.spans, { direction }),
    [trace.spans, direction],
  );

  // Extent of the laid-out graph plus the root's position, used to decide whether
  // a full fit stays legible and, if not, where to anchor the readable viewport.
  const bounds = useMemo(() => {
    let maxX = 0;
    let maxY = 0;
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    for (const node of nodes) {
      maxX = Math.max(maxX, node.position.x + NODE_WIDTH);
      maxY = Math.max(maxY, node.position.y + NODE_HEIGHT);
      minX = Math.min(minX, node.position.x);
      minY = Math.min(minY, node.position.y);
    }
    const realMinX = Number.isFinite(minX) ? minX : 0;
    const realMinY = Number.isFinite(minY) ? minY : 0;
    // Anchor on the root span itself, which is where reading starts.
    const root = nodes.find((node) => node.data.span.parentId === null) ?? nodes[0];
    return {
      width: Math.max(0, maxX - realMinX),
      height: Math.max(0, maxY - realMinY),
      originX: root?.position.x ?? realMinX,
      originY: root?.position.y ?? realMinY,
    };
  }, [nodes]);

  // Calling setViewport before ReactFlow has initialized is silently ignored, so
  // the first trace is framed from onInit. Later traces (the user picks another
  // run) are framed here; re-framing on selection would fight the user's pan.
  const ready = useRef(false);
  useEffect(() => {
    if (!ready.current) return;
    if (lastTraceId.current === trace.id) return;
    lastTraceId.current = trace.id;
    const handle = window.setTimeout(() => frameTrace(flow, bounds), 40);
    return () => window.clearTimeout(handle);
  }, [trace.id, flow, bounds]);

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
      onInit={(instance) => {
        ready.current = true;
        lastTraceId.current = trace.id;
        frameTrace(instance, bounds);
      }}
      onNodeClick={onNodeClick}
      onNodeMouseEnter={(_, node) => hoverSpan(node.id)}
      onNodeMouseLeave={() => hoverSpan(null)}
      nodesDraggable={false}
      nodesConnectable={false}
      elementsSelectable
      minZoom={0.05}
      maxZoom={2.5}
      fitViewOptions={{ maxZoom: 1, padding: 0.1 }}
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

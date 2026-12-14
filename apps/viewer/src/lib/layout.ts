import dagre from "@dagrejs/dagre";
import type { Edge } from "@xyflow/react";
import { MarkerType, Position } from "@xyflow/react";
import { buildGraph, type Span } from "@agentarena/schema";
import type { TraceNode } from "../components/TraceNode.js";

/**
 * Layered DAG layout via dagre. Agent traces are trees with the occasional
 * cross-link (retry/handoff), which is exactly what a layered layout is good at:
 * depth on one axis, siblings spread on the other.
 */

export const NODE_WIDTH = 232;
export const NODE_HEIGHT = 68;

export interface LayoutOptions {
  direction?: "TB" | "LR";
}

export function layoutTrace(
  spans: readonly Span[],
  options: LayoutOptions = {},
): { nodes: TraceNode[]; edges: Edge[] } {
  const direction = options.direction ?? "TB";
  const { nodes: graphNodes, edges: graphEdges } = buildGraph(spans);

  const g = new dagre.graphlib.Graph({ multigraph: true });
  g.setGraph({
    rankdir: direction,
    nodesep: 26,
    ranksep: 64,
    edgesep: 12,
    marginx: 24,
    marginy: 24,
  });
  g.setDefaultEdgeLabel(() => ({}));

  for (const node of graphNodes) {
    g.setNode(node.id, { width: NODE_WIDTH, height: NODE_HEIGHT });
  }
  for (const edge of graphEdges) {
    g.setEdge(edge.source, edge.target, {}, edge.id);
  }

  dagre.layout(g);

  const byId = new Map(spans.map((s) => [s.id, s]));
  const nodes: TraceNode[] = graphNodes.map((node) => {
    const laid = g.node(node.id) as { x: number; y: number } | undefined;
    const span = byId.get(node.id)!;
    return {
      id: node.id,
      type: "trace",
      position: {
        x: (laid?.x ?? 0) - NODE_WIDTH / 2,
        y: (laid?.y ?? 0) - NODE_HEIGHT / 2,
      },
      // dagre already knows every card's size, but React Flow only learns a node's
      // dimensions by measuring the DOM -- and the minimap draws nothing for a node
      // it has no dimensions for. Seeding them from the layout constant gives the
      // minimap dots on first paint instead of an empty frame.
      initialWidth: NODE_WIDTH,
      initialHeight: NODE_HEIGHT,
      data: { span, depth: node.depth },
      sourcePosition: direction === "TB" ? Position.Bottom : Position.Right,
      targetPosition: direction === "TB" ? Position.Top : Position.Left,
    };
  });

  const edges: Edge[] = graphEdges.map((edge) => ({
    id: edge.id,
    source: edge.source,
    target: edge.target,
    type: "smoothstep",
    animated: edge.kind === "spawn" || edge.kind === "handoff",
    style: { strokeWidth: edge.kind === "child" ? 1.25 : 1.5 },
    markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14 },
    data: { kind: edge.kind, label: edge.label },
    ...(edge.label ? { label: edge.label } : {}),
  }));

  return { nodes, edges };
}

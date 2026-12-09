/**
 * Arena graphs: the loop a designer composes, as data.
 *
 * A graph is the *specification* of a research loop and a trace is the *record*
 * of one run of it. Keeping them distinct types with an explicit mapping
 * (`SpecNode.id` becomes `Span.attributes.arenaNodeId`) is what lets the viewer
 * say "this ran here in your loop", and later replay or diff two runs of the
 * same graph.
 *
 * Deliberately not a general workflow format: no conditionals DSL, no typed
 * ports. Nodes are verbs with a prompt and a few settings; edges are "then".
 * Loops are expressed by an edge pointing backwards (see `SpecNode.maxRounds`),
 * which is the one control-flow primitive a research loop actually needs.
 */

/** What a node DOES. Each kind maps to one driver implementation. */
export type SpecNodeKind =
  | "input" // seed the run with a question/context
  | "plan" // ask a model to decompose the goal into sub-queries
  | "search" // fan out web queries
  | "fetch" // read the pages behind results
  | "analyse" // ask a model to extract/summarise (no tool use)
  | "loop" // repeat its children until maxRounds or until a model says stop
  | "output"; // final answer

export const SPEC_NODE_KINDS: readonly SpecNodeKind[] = [
  "input",
  "plan",
  "search",
  "fetch",
  "analyse",
  "loop",
  "output",
];

export interface SpecNode {
  id: string;
  kind: SpecNodeKind;
  /** Short label shown in the composer and on the span. */
  title: string;
  /** Instruction/template for model-backed nodes; supports {{goal}}, {{input}}, {{findings}}. */
  prompt?: string;
  /** Template vars, e.g. { query: "{{goal}}" }. */
  config?: Record<string, unknown>;
  /** Only for kind "loop": how many rounds before it gives up. */
  maxRounds?: number;
  /** Composer position. Layout is user intent, so it lives in the graph. */
  position?: { x: number; y: number };
}

export interface SpecEdge {
  id: string;
  source: string;
  target: string;
  /**
   * `next` is straight-line control flow. `feedback` closes a loop (it points
   * backwards); the runner treats a feedback edge as "repeat the loop body".
   */
  kind?: "next" | "feedback";
}

export interface ArenaSpec {
  id: string;
  name: string;
  description?: string;
  nodes: readonly SpecNode[];
  edges: readonly SpecEdge[];
  createdAt: number;
  updatedAt: number;
}

export interface SpecIssue {
  severity: "error" | "warning";
  message: string;
  nodeId?: string;
}

/**
 * Structural checks a composer must surface *before* running. A loop that
 * cannot run should say so while it is being drawn, not after it burns tokens.
 */
export function validateSpec(spec: ArenaSpec): SpecIssue[] {
  const issues: SpecIssue[] = [];
  const ids = new Set(spec.nodes.map((n) => n.id));

  const inputs = spec.nodes.filter((n) => n.kind === "input");
  const outputs = spec.nodes.filter((n) => n.kind === "output");
  if (inputs.length === 0) {
    issues.push({ severity: "error", message: "Graph has no input node to start from" });
  }
  if (outputs.length === 0) {
    issues.push({ severity: "error", message: "Graph has no output node to collect the answer" });
  }
  if (inputs.length > 1) {
    issues.push({ severity: "warning", message: "Multiple input nodes; only the first is used" });
  }

  for (const node of spec.nodes) {
    if (node.kind === "loop" && (node.maxRounds ?? 0) < 1) {
      issues.push({
        severity: "error",
        message: `Loop "${node.title}" needs maxRounds of at least 1`,
        nodeId: node.id,
      });
    }
    if ((node.kind === "plan" || node.kind === "analyse" || node.kind === "output") && !node.prompt?.trim()) {
      issues.push({
        severity: "warning",
        message: `"${node.title}" has no prompt; it will use the default`,
        nodeId: node.id,
      });
    }
  }

  for (const edge of spec.edges) {
    if (!ids.has(edge.source) || !ids.has(edge.target)) {
      issues.push({
        severity: "error",
        message: `Edge ${edge.id} references a missing node`,
      });
    }
  }

  // A backward edge is how a graph repeats part of itself, but only when it is
  // marked `feedback`: that is the edge the runner knows to re-run. Drawn as a
  // plain `next` edge it is a cycle, and it used to pass silently — reachability
  // still found every node, so nothing warned, while the ordering simply never
  // emitted the nodes on the cycle and the run quietly did less than the graph
  // said it would.
  for (const cycle of nextEdgeCycles(spec)) {
    issues.push({
      severity: "error",
      message:
        `Cycle among next edges: ${cycle.join(" → ")}. ` +
        "Mark one edge in this cycle as a feedback edge to repeat it as a loop, or remove the edge.",
      nodeId: cycle[0],
    });
  }

  // Every node must be reachable from the input, or the composed spec silently
  // ignores part of what the user drew.
  const start = inputs[0];
  if (start) {
    const forward = new Map<string, string[]>();
    for (const edge of spec.edges) {
      if (edge.kind === "feedback") continue;
      const list = forward.get(edge.source) ?? [];
      list.push(edge.target);
      forward.set(edge.source, list);
    }
    const seen = new Set<string>([start.id]);
    const queue = [start.id];
    while (queue.length > 0) {
      const id = queue.shift()!;
      for (const next of forward.get(id) ?? []) {
        if (seen.has(next)) continue;
        seen.add(next);
        queue.push(next);
      }
    }
    for (const node of spec.nodes) {
      if (!seen.has(node.id)) {
        issues.push({
          severity: "warning",
          message: `"${node.title}" is unreachable from the input node`,
          nodeId: node.id,
        });
      }
    }
  }

  return issues;
}

/**
 * Rank for picking the next node among those whose dependencies are satisfied.
 * Topological order alone is ambiguous once a node has two ready successors:
 * `loop` leads to both `search` and `output`, so a plain queue can emit the final
 * answer before the analysis that feeds it. Input goes first, output goes last,
 * everything else in between.
 */
function readyRank(node: SpecNode | undefined): number {
  if (node?.kind === "input") return 0;
  if (node?.kind === "output") return 2;
  return 1;
}

/** Nodes in execution order (topological over `next` edges, input first, output last).
 *
 * Throws on a cycle among `next` edges instead of returning a short list. Kahn's
 * algorithm has nothing to emit for a node on a cycle, so the old version handed
 * back a partial order and the callers ran a partial graph; `validateSpec`
 * reports the same condition, and this throw is the backstop for a caller that
 * orders a graph it never validated.
 */
export function executionOrder(spec: ArenaSpec): SpecNode[] {
  const byId = new Map(spec.nodes.map((n) => [n.id, n]));
  const indegree = new Map<string, number>(spec.nodes.map((n) => [n.id, 0]));
  const forward = new Map<string, string[]>();
  for (const edge of spec.edges) {
    if (edge.kind === "feedback") continue;
    forward.set(edge.source, [...(forward.get(edge.source) ?? []), edge.target]);
    indegree.set(edge.target, (indegree.get(edge.target) ?? 0) + 1);
  }
  const ready = spec.nodes.filter((n) => (indegree.get(n.id) ?? 0) === 0).map((n) => n.id);
  const ordered: SpecNode[] = [];
  while (ready.length > 0) {
    ready.sort((a, b) => readyRank(byId.get(a)) - readyRank(byId.get(b)));
    const id = ready.shift()!;
    const node = byId.get(id);
    if (node) ordered.push(node);
    for (const next of forward.get(id) ?? []) {
      const remaining = (indegree.get(next) ?? 1) - 1;
      indegree.set(next, remaining);
      if (remaining === 0) ready.push(next);
    }
  }
  if (ordered.length < spec.nodes.length) {
    const [cycle] = nextEdgeCycles(spec);
    const shown = cycle ? cycle.join(" → ") : "unknown";
    throw new Error(
      `Graph has a cycle among next edges (${shown}); mark one edge in it as a feedback edge to repeat it as a loop, or remove the edge.`,
    );
  }
  return ordered;
}

/**
 * Cycles formed by `next` edges, one entry per back edge, as node ids ending on
 * the node they return to (`a → b → a`). `feedback` edges are skipped: they are
 * the supported way to close a loop.
 *
 * Iterative DFS. A spec is small, but the same walk runs on every validation and
 * the depth lesson from the trace tree applies to any parent-chain traversal;
 * the explicit stack costs nothing.
 */
export function nextEdgeCycles(spec: ArenaSpec): string[][] {
  const forward = new Map<string, string[]>();
  for (const edge of spec.edges) {
    if (edge.kind === "feedback") continue;
    forward.set(edge.source, [...(forward.get(edge.source) ?? []), edge.target]);
  }
  const state = new Map<string, 0 | 1 | 2>(); // 0 unvisited, 1 on the walk, 2 done
  const path: string[] = [];
  const onPath = new Map<string, number>();
  const cycles: string[][] = [];

  for (const start of spec.nodes) {
    if ((state.get(start.id) ?? 0) === 2) continue;
    // A frame per node: which node, and the index of the next edge to follow.
    const frames: Array<{ id: string; next: number }> = [{ id: start.id, next: 0 }];
    state.set(start.id, 1);
    onPath.set(start.id, path.length);
    path.push(start.id);

    while (frames.length > 0) {
      const frame = frames[frames.length - 1]!;
      const edges = forward.get(frame.id) ?? [];
      if (frame.next >= edges.length) {
        state.set(frame.id, 2);
        onPath.delete(frame.id);
        path.pop();
        frames.pop();
        continue;
      }
      const target = edges[frame.next]!;
      frame.next += 1;
      const seen = state.get(target) ?? 0;
      if (seen === 1) {
        const at = onPath.get(target);
        if (at !== undefined) cycles.push([...path.slice(at), target]);
        continue;
      }
      if (seen === 2) continue;
      state.set(target, 1);
      onPath.set(target, path.length);
      path.push(target);
      frames.push({ id: target, next: 0 });
    }
  }
  return cycles;
}

/** A starter spec: the smallest research loop that is actually useful. */
export function defaultResearchSpec(now: number): ArenaSpec {
  const nodes: SpecNode[] = [
    {
      id: "input-1",
      kind: "input",
      title: "Question",
      config: { goal: "" },
      position: { x: 0, y: 120 },
    },
    {
      id: "plan-1",
      kind: "plan",
      title: "Plan queries",
      prompt: "Break this research question into 3 focused web search queries. Return one query per line, no numbering.\n\nQuestion: {{goal}}",
      position: { x: 260, y: 120 },
    },
    {
      id: "loop-1",
      kind: "loop",
      title: "Research round",
      maxRounds: 2,
      position: { x: 520, y: 120 },
    },
    {
      id: "search-1",
      kind: "search",
      title: "Search",
      config: { limit: 5 },
      position: { x: 780, y: 40 },
    },
    {
      id: "analyse-1",
      kind: "analyse",
      title: "Extract findings",
      prompt: "From these search results, extract concrete facts that answer the question. Note gaps.\n\nQuestion: {{goal}}\n\nResults:\n{{results}}",
      position: { x: 780, y: 200 },
    },
    {
      id: "output-1",
      kind: "output",
      title: "Answer",
      prompt: "Write a sourced answer to the question using only the findings.\n\nQuestion: {{goal}}\n\nFindings:\n{{findings}}",
      position: { x: 1040, y: 120 },
    },
  ];
  const edges: SpecEdge[] = [
    { id: "e-input-plan", source: "input-1", target: "plan-1", kind: "next" },
    { id: "e-plan-loop", source: "plan-1", target: "loop-1", kind: "next" },
    { id: "e-loop-search", source: "loop-1", target: "search-1", kind: "next" },
    { id: "e-search-analyse", source: "search-1", target: "analyse-1", kind: "next" },
    { id: "e-analyse-loop", source: "analyse-1", target: "loop-1", kind: "feedback" },
    { id: "e-loop-output", source: "loop-1", target: "output-1", kind: "next" },
  ];
  return {
    id: `spec-${now.toString(36)}`,
    name: "research loop",
    description: "Plan queries, search, extract findings, repeat, answer.",
    nodes,
    edges,
    createdAt: now,
    updatedAt: now,
  };
}

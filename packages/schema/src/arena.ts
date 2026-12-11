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

/**
 * Most passes over one loop body a single run may make, nesting included.
 *
 * The runner always had this ceiling (it was a private HARD_ROUND_LIMIT) but
 * applied it by clamping `maxRounds` without telling anyone, so a graph asking
 * for 40 rounds ran 12. It lives next to the validation now so the composer can
 * refuse the graph before it runs instead of quietly doing less.
 */
export const MAX_LOOP_PASSES = 12;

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
    // A limit the runner cannot honour has to be an error, not a coercion: see
    // nodeLimit. `slice(0, -1)` drops the last result and `slice(0, NaN)` drops
    // all of them, so a mistyped field quietly runs a different graph than the
    // one on the canvas.
    if ((node.kind === "search" || node.kind === "fetch") && isLimitDeclared(node)) {
      if (nodeLimit(node) === null) {
        issues.push({
          severity: "error",
          message:
            `"${node.title}" has limit ${JSON.stringify(node.config?.limit)}, which is not a whole number of items; ` +
            "use 1 or more, or leave it empty for the default.",
          nodeId: node.id,
        });
      }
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

  // Cost, before it is spent. A loop's work is its `maxRounds` multiplied by
  // every loop around it, and the runner used to apply its ceiling by silently
  // clamping `maxRounds` — a graph declaring 40 rounds ran 12 and reported
  // nothing — while nesting was not modelled at all: a loop inside a loop had its
  // body claimed by the outer one and its own rounds never ran. Both are errors
  // the composer can show while the graph is still being drawn.
  for (const loop of spec.nodes) {
    if (loop.kind !== "loop") continue;
    const chain = loopChain(spec, loop.id);
    if (new Set(chain).size !== chain.length) {
      issues.push({
        severity: "error",
        message: `Loop "${loop.title}" is nested inside itself (${chain.join(" -> ")}); a loop cannot be its own body.`,
        nodeId: loop.id,
      });
      continue;
    }
    const passes = passesFor(spec, chain);
    if (passes > MAX_LOOP_PASSES) {
      const names = new Map(spec.nodes.map((n) => [n.id, n.title]));
      const product = chain.map((id) => `${roundsOf(spec, id)} (${names.get(id)})`).join(" × ");
      issues.push({
        severity: "error",
        message:
          `Loop "${loop.title}" would run ${passes} passes over its body` +
          (chain.length > 1 ? ` (${product})` : "") +
          `, over the ${MAX_LOOP_PASSES}-pass limit for one run. ` +
          "Lower maxRounds, or move part of the work outside the loop.",
        nodeId: loop.id,
      });
    }
  }

  return issues;
}

/**
 * Whether a spec actually declares a limit, as opposed to leaving the field empty.
 *
 * `undefined`, `null`, `""` and `"   "` all mean "not filled in" and keep the
 * caller's default; a declared value has to be usable.
 */
function isLimitDeclared(node: SpecNode): boolean {
  const raw = node.config?.limit;
  if (raw === undefined || raw === null) return false;
  return !(typeof raw === "string" && raw.trim() === "");
}

/**
 * The per-node collection limit a spec declares in `config.limit`.
 *
 * The composer offers "search limit" as a plain field, so what arrives here is
 * whatever a human typed: `5`, `"5"`, `""`, `2.5`, `-1`. `Number()` turns those
 * into 5, 5, 0, 2.5 and -1, and `results.slice(0, -1)` silently drops the LAST
 * result while `slice(0, 0.5)` keeps only the first — a fetch node that says
 * "limit 1.5" reads 2 pages and a search node that says "limit -1" reads all but
 * one, with nothing failing. Every caller wants the same answer, so the rule
 * lives here and is exported: a missing or unusable limit means "use the default",
 * a fractional one rounds down, and anything below 1 is a validation error rather
 * than a silent reinterpretation of what the user drew.
 *
 * Returns null when the value cannot be used, so a caller can fall back to its own
 * default *and* the composer can report it, instead of each site inventing a
 * coercion and disagreeing.
 */
export function nodeLimit(node: SpecNode): number | null {
  const raw = node.config?.limit;
  if (raw === undefined || raw === null) return null;
  // A string field arrives from a text input: "" and "   " are "not filled in",
  // not zero. Number("") === 0 would turn an empty box into "collect nothing".
  if (typeof raw === "string" && raw.trim() === "") return null;
  const value = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(value)) return null;
  const floored = Math.floor(value);
  return floored < 1 ? null : floored;
}

/**
 * The most times any single node inside a loop runs in one execution.
 *
 * That is the graph's cost, and the number the composer shows before a run burns
 * tokens: a node inside a two-round loop inside a three-round loop runs six
 * times. Exported so the composer and the runner cannot drift apart on it.
 */
export function loopPasses(spec: ArenaSpec): number {
  let max = 1;
  for (const loop of spec.nodes) {
    if (loop.kind !== "loop") continue;
    max = Math.max(max, passesFor(spec, loopChain(spec, loop.id)));
  }
  return max;
}

/**
 * The loops that run `loopId`, outermost first and `loopId` last.
 *
 * Ownership follows `next` edges only: a `feedback` edge closes a loop, it does
 * not put its target inside another body. Descent stops at the first loop on each
 * path, because that loop owns everything below it. When two loops can both
 * reach a third, the shorter path wins so the answer is stable rather than
 * dependent on edge order.
 */
function loopChain(spec: ArenaSpec, loopId: string): string[] {
  const nearest = new Map<string, string>();
  for (const parent of spec.nodes) {
    if (parent.kind !== "loop" || parent.id === loopId) continue;
    for (const child of ownedLoops(spec, parent.id)) {
      const existing = nearest.get(child);
      // Prefer the nearest owner; on a tie keep the first by node order.
      if (existing === undefined || distance(spec, parent.id, child) < distance(spec, existing, child)) {
        nearest.set(child, parent.id);
      }
    }
  }
  const chain = [loopId];
  const guard = new Set<string>([loopId]);
  let cursor = loopId;
  for (;;) {
    const parent = nearest.get(cursor);
    if (parent === undefined || guard.has(parent)) {
      if (parent !== undefined) chain.unshift(parent); // self-nesting, reported by the caller
      break;
    }
    guard.add(parent);
    chain.unshift(parent);
    cursor = parent;
  }
  return chain;
}

/** Loops reachable from `loopId` over `next` edges without passing through another loop. */
function ownedLoops(spec: ArenaSpec, loopId: string): Set<string> {
  return new Set(loopTargets(spec, loopId).loops);
}

/**
 * Walk `next` edges from `loopId`, stopping the descent at each loop reached.
 * Returns the loops found and the distance (in edges) to each.
 */
function loopTargets(spec: ArenaSpec, loopId: string): { loops: string[]; distance: Map<string, number> } {
  const forward = new Map<string, string[]>();
  for (const edge of spec.edges) {
    if (edge.kind === "feedback") continue;
    forward.set(edge.source, [...(forward.get(edge.source) ?? []), edge.target]);
  }
  const byId = new Map(spec.nodes.map((n) => [n.id, n]));
  const distance = new Map<string, number>();
  const loops: string[] = [];
  const seen = new Set<string>([loopId]);
  const queue: Array<[string, number]> = (forward.get(loopId) ?? []).map((id) => [id, 1] as [string, number]);
  while (queue.length > 0) {
    const [id, depth] = queue.shift()!;
    if (seen.has(id)) continue;
    const node = byId.get(id);
    if (!node) continue;
    if (node.kind === "loop") {
      seen.add(id);
      loops.push(id);
      distance.set(id, depth);
      continue; // this loop owns everything below it
    }
    seen.add(id);
    for (const next of forward.get(id) ?? []) queue.push([next, depth + 1]);
  }
  return { loops, distance };
}

function distance(spec: ArenaSpec, from: string, to: string): number {
  const { distance: dist } = loopTargets(spec, from);
  return dist.get(to) ?? Number.MAX_SAFE_INTEGER;
}

function roundsOf(spec: ArenaSpec, loopId: string): number {
  return Math.max(1, spec.nodes.find((n) => n.id === loopId)?.maxRounds ?? 1);
}

function passesFor(spec: ArenaSpec, chain: readonly string[]): number {
  let passes = 1;
  for (const id of chain) passes *= roundsOf(spec, id);
  return passes;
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

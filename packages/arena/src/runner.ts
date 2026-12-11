import {
  executionOrder,
  validateSpec,
  type ArenaSpec,
  type SpecNode,
} from "@agentarena/schema";
import { SpanRecorder, type SpanInit, type RunSink } from "./spans.js";
import { renderTemplate } from "./template.js";

/**
 * Drivers are the outside world: a model, a search index, a page fetcher.
 *
 * They are injected rather than imported so the runner is testable without
 * network access, and so the same graph can run against a fake driver in CI and
 * a real `pi`/`ketch` process locally. A driver failure is a span, not a throw:
 * one dead query should not destroy a ten-minute research run.
 */
export interface ModelDriver {
  readonly id: string;
  complete(input: { prompt: string; system?: string }): Promise<{ text: string; model?: string }>;
}

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface SearchDriver {
  readonly id: string;
  search(input: { query: string; limit: number }): Promise<SearchResult[]>;
}

export interface FetchDriver {
  readonly id: string;
  fetch(input: { url: string }): Promise<{ title: string; text: string }>;
}

export interface Drivers {
  model: ModelDriver;
  search: SearchDriver;
  fetch?: FetchDriver;
}

export interface RunOptions {
  spec: ArenaSpec;
  /** The research question. Overrides the input node's configured goal. */
  goal: string;
  drivers: Drivers;
  sink: RunSink;
  traceId: string;
  /** Called when the run produces its final answer. */
  onAnswer?: (answer: string) => void;
  signal?: AbortSignal;
}

export interface RunResult {
  traceId: string;
  answer: string;
  findings: string[];
  rounds: number;
  nodesRun: number;
  errors: string[];
}

/** Guards against a graph that loops more than its declared rounds. */
const HARD_ROUND_LIMIT = 12;

interface NodeOutcome {
  output: string;
  queries?: string[];
  results?: SearchResult[];
  findings?: string[];
}

/**
 * Runs a composed spec, emitting one span per node (and per round of a loop).
 *
 * Execution model: nodes run in `executionOrder`; a `loop` node re-runs its body
 * up to `maxRounds` times, and its body is the set of nodes reachable from it
 * without passing through another loop or the output. Values flow forward
 * through a small context (`goal`, `queries`, `results`, `findings`, `round`),
 * which is all a research loop needs; there is no general dataflow engine here
 * on purpose.
 */
export async function runSpec(options: RunOptions): Promise<RunResult> {
  const { spec, goal, drivers, sink, traceId } = options;

  const issues = validateSpec(spec).filter((issue) => issue.severity === "error");
  if (issues.length > 0) {
    throw new Error(`Graph cannot run: ${issues.map((issue) => issue.message).join("; ")}`);
  }

  const recorder = new SpanRecorder(traceId, sink);
  const order = executionOrder(spec);
  const errors: string[] = [];
  const findings: string[] = [];
  let queries: string[] = [];
  let results: SearchResult[] = [];
  let answer = "";
  let rounds = 0;
  let nodesRun = 0;
  let lastOutput = "";

  const root = recorder.start({
    parentId: null,
    kind: "agent",
    name: spec.name,
    attributes: { specId: spec.id, goal, nodeCount: spec.nodes.length },
  });

  const checkAborted = (): void => {
    if (options.signal?.aborted) {
      const reason = options.signal.reason;
      throw reason instanceof Error ? reason : new Error("run cancelled");
    }
  };

  const variables = (): Record<string, string> => ({
    goal,
    input: lastOutput,
    queries: queries.join("\n"),
    results: formatResults(results),
    findings: findings.join("\n\n"),
    round: String(rounds),
  });

  /** Body nodes of a loop: everything downstream of it that is not the output. */
  const loopBody = (loop: SpecNode): SpecNode[] => {
    const forward = new Map<string, string[]>();
    for (const edge of spec.edges) {
      if (edge.kind === "feedback") continue;
      forward.set(edge.source, [...(forward.get(edge.source) ?? []), edge.target]);
    }
    const byId = new Map(spec.nodes.map((n) => [n.id, n]));
    const body: SpecNode[] = [];
    const seen = new Set<string>([loop.id]);
    const queue = [...(forward.get(loop.id) ?? [])];
    while (queue.length > 0) {
      const id = queue.shift()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const node = byId.get(id);
      if (!node) continue;
      if (node.kind === "output" || node.kind === "input") continue;
      body.push(node);
      for (const next of forward.get(id) ?? []) queue.push(next);
    }
    // Stable order: keyboard order of the graph, not visit order.
    return order.filter((node) => body.some((b) => b.id === node.id));
  };

  const runNode = async (node: SpecNode, parentId: string): Promise<NodeOutcome> => {
    checkAborted();
    nodesRun += 1;
    const init: SpanInit = {
      parentId,
      kind: kindOf(node),
      name: node.title,
      attributes: { arenaNodeId: node.id, arenaNodeKind: node.kind },
    };
    const { id } = recorder.start(init);

    try {
      let outcome: NodeOutcome;
      switch (node.kind) {
        case "input":
          outcome = { output: goal, findings: [] };
          break;
        case "plan": {
          const prompt = renderTemplate(node.prompt ?? DEFAULT_PLAN, variables());
          const result = await drivers.model.complete({ prompt });
          queries = parseQueries(result.text);
          outcome = { output: result.text, queries };
          break;
        }
        case "search": {
          const limit = Number(node.config?.limit ?? 5);
          const batch = queries.length > 0 ? queries : [goal];
          const collected: SearchResult[] = [];
          for (const query of batch) {
            checkAborted();
            const searchSpan = recorder.start({
              parentId: id,
              kind: "retrieval",
              name: `search: ${query}`,
              attributes: { query, driver: drivers.search.id, arenaNodeId: node.id },
            });
            try {
              const found = await drivers.search.search({ query, limit });
              collected.push(...found);
              recorder.finish(searchSpan.id, "ok", { resultCount: found.length });
            } catch (error) {
              // A failed query is recorded and skipped; the round continues.
              recorder.fail(searchSpan.id, error);
              errors.push(error instanceof Error ? error.message : String(error));
            }
          }
          results = collected;
          outcome = { output: formatResults(collected), results: collected };
          break;
        }
        case "fetch": {
          if (!drivers.fetch) throw new Error("no fetch driver configured");
          const pages: string[] = [];
          for (const result of results.slice(0, Number(node.config?.limit ?? 3))) {
            checkAborted();
            // Search drivers hand back whatever the index contained, and a URL
            // that does not parse must cost this one page, not the node: the
            // parse used to happen outside the try, so `new URL` threw past the
            // per-page catch and killed the fetch node (and every page after it)
            // before any of them was attempted.
            const fetchSpan = recorder.start({
              parentId: id,
              kind: "retrieval",
              name: `fetch: ${urlHost(result.url)}`,
              attributes: { url: result.url, arenaNodeId: node.id },
            });
            try {
              const page = await drivers.fetch.fetch({ url: result.url });
              pages.push(`## ${page.title}\n${page.text}`);
              recorder.finish(fetchSpan.id, "ok", { chars: page.text.length });
            } catch (error) {
              recorder.fail(fetchSpan.id, error);
              errors.push(error instanceof Error ? error.message : String(error));
            }
          }
          outcome = { output: pages.join("\n\n") };
          break;
        }
        case "analyse": {
          const prompt = renderTemplate(node.prompt ?? DEFAULT_ANALYSE, variables());
          const result = await drivers.model.complete({ prompt });
          findings.push(result.text);
          outcome = { output: result.text, findings: [result.text] };
          break;
        }
        case "output": {
          const prompt = renderTemplate(node.prompt ?? DEFAULT_OUTPUT, variables());
          const result = await drivers.model.complete({ prompt });
          answer = result.text;
          options.onAnswer?.(result.text);
          outcome = { output: result.text };
          break;
        }
        case "loop":
          // The loop node itself is a marker; its body is not run here.
          outcome = { output: "" };
          break;
        default:
          outcome = { output: "" };
      }
      recorder.finish(id, "ok", outcome.queries ? { queries: outcome.queries } : undefined);
      lastOutput = outcome.output;
      return outcome;
    } catch (error) {
      recorder.fail(id, error);
      errors.push(error instanceof Error ? error.message : String(error));
      throw error;
    }
  };

  // Nodes owned by a loop body must NOT also run at top level: the loop runs
  // them, once per round. Executing them here as well would double the work of
  // every loop (and was the first bug this runner had).
  const ownedByLoop = new Set<string>();
  for (const node of order) {
    if (node.kind !== "loop") continue;
    for (const inner of loopBody(node)) ownedByLoop.add(inner.id);
  }

  try {
    for (const node of order) {
      checkAborted();
      if (ownedByLoop.has(node.id)) continue;
      if (node.kind === "loop") {
        const body = loopBody(node);
        const maxRounds = Math.min(node.maxRounds ?? 1, HARD_ROUND_LIMIT);
        const loopSpan = recorder.start({
          parentId: root.id,
          kind: "loop",
          name: node.title,
          attributes: { arenaNodeId: node.id, maxRounds, body: body.map((n) => n.id) },
        });
        let failed = false;
        for (let round = 1; round <= maxRounds; round++) {
          rounds = round;
          recorder.record({
            parentId: loopSpan.id,
            kind: "node",
            name: `round ${round}`,
            attributes: { arenaNodeId: node.id, round },
          });
          for (const inner of body) {
            try {
              await runNode(inner, loopSpan.id);
            } catch {
              // Body failure ends the loop but still produces an answer.
              failed = true;
              break;
            }
          }
          if (failed) break;
        }
        // Rounds are stored directly; nothing to add. Close with the count.
        recorder.finish(loopSpan.id, "ok", { roundsCompleted: rounds });
        continue;
      }
      if (node.kind === "input") {
        await runNode(node, root.id);
        continue;
      }
      await runNode(node, root.id);
    }
    recorder.finish(root.id, errors.length > 0 ? "error" : "ok", {
      rounds,
      nodesRun,
      errorCount: errors.length,
    });
  } catch (error) {
    recorder.fail(root.id, error);
    throw error;
  }

  return { traceId, answer, findings, rounds, nodesRun, errors };
}

function kindOf(node: SpecNode): SpanInit["kind"] {
  switch (node.kind) {
    case "input":
      return "message";
    case "plan":
    case "analyse":
    case "output":
      return "llm";
    case "search":
    case "fetch":
      return "retrieval";
    case "loop":
      return "loop";
    default:
      return "node";
  }
}

/** Host for a span name; a URL that will not parse still needs a label. */
function urlHost(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

/** Queries, one per line, tolerating numbering and bullets from the model. */export function parseQueries(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.replace(/^\s*(?:[-*]|\d+[.)])\s*/, "").trim())
    .filter((line) => line.length > 0 && !line.toLowerCase().startsWith("here are"))
    .slice(0, 6);
}

export function formatResults(results: readonly SearchResult[]): string {
  if (results.length === 0) return "(no results)";
  return results
    .map((result, index) => `${index + 1}. ${result.title}\n   ${result.url}\n   ${result.snippet}`)
    .join("\n");
}

const DEFAULT_PLAN =
  "Break this research question into 3 focused web search queries. Return one query per line, no numbering.\n\nQuestion: {{goal}}";
const DEFAULT_ANALYSE =
  "Extract concrete findings that answer the question. Note gaps.\n\nQuestion: {{goal}}\n\nResults:\n{{results}}";
const DEFAULT_OUTPUT =
  "Answer the question using only these findings, citing sources.\n\nQuestion: {{goal}}\n\nFindings:\n{{findings}}";

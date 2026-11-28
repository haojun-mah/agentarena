# Spec: Agent Arena — compose, run, and watch a research loop

## Problem Statement

When an agent does research, the only account of what happened is a transcript.
That loses exactly what you need when a run goes wrong or a run is slow:

- **Latency is invisible.** A 38-minute run reads as 150 chat messages. You cannot see that one LLM call took 106 seconds and everything else was fast.
- **Parallelism is invisible.** Three tool calls fired at once appear as three consecutive lines. Nothing tells you they overlapped, or that they did not.
- **Structure is invisible.** You cannot tell which search belonged to which plan, or which of four attempts produced the answer that was used.
- **Cost is invisible.** Token and dollar spend per step is not in the transcript at all.
- **Authoring is invisible.** There is no way to say "this is the loop I meant to run" and then see whether that is the loop that actually ran. Every research loop is re-written as ad-hoc code or prose, so two runs of "the same" loop are not comparable.

The last one is the real gap. A harness can record what happened, but nothing lets a person *design* a research loop, run it, and read the result in the same vocabulary.

## Solution

**Agent Arena** is one local tool with two halves that share a single data model.

1. **A trace viewer.** Point it at a running agent (or an existing session file) and see the run as a graph, a timeline, and a tree — all linked by one selection, with measured durations, real overlap, token and dollar totals, and per-span detail.

2. **An arena.** Drag nodes onto a canvas to compose a research loop — *question → plan queries → loop{search → extract} → answer* — connect them, run it, and watch spans appear on that same canvas as the loop executes. Then read the finished run in the viewer, and re-read it later as a saved artifact.

The unifying claim, and the reason both halves are one project: **a loop you composed and a loop that ran are the same data.** A composed loop is a *spec* (authored nodes and edges). A run is a *trace* (observed spans). The runner maps one to the other, so:

- the canvas that edits the loop is the canvas that shows the run,
- a span can name the node that produced it (`arenaNodeId`),
- two runs of the same spec can be diffed, and a run can be replayed.

Everything is local: a single Node process, files on disk, no accounts, no cloud.

## User Stories

### Reading a run (viewer)

1. As an agent developer, I want to open a trace from a file or a live agent and see it as a graph, so that I understand the shape of the run before reading any content.
2. As an agent developer, I want a timeline view with real durations, so that I can tell a slow LLM call from a stall in orchestration.
3. As an agent developer, I want parallel work to be visibly overlapping rather than sequential, so that I can tell whether my loop actually fanned out.
4. As an agent developer, I want a collapsible tree, so that I can see what nested under what without losing my place.
5. As an agent developer, I want to click a span anywhere and have it highlight in every view, so that I never have to re-find the same span three times.
6. As an agent developer, I want a detail panel with content blocks, usage, attributes and children, so that I can audit one step without dumping the whole transcript.
7. As an agent developer, I want busy time to be a union of working intervals rather than a sum, so that parallel work does not report more than wall clock.
8. As an agent developer, I want token and dollar totals on the top bar, so that I know the cost of a run at a glance.
9. As an agent developer, I want large traces to open in a legible view instead of an unreadable speck-field, so that a 400-span run is still usable.
10. As an agent developer, I want a graph to lay out according to its shape (deep transcripts downward, wide fan-outs left-to-right), so that the picture matches how the run reads.
11. As an agent developer, I want the run list to be grouped by project, so that I can find yesterday's run without remembering a session id.
12. As an agent developer, I want to inspect a run without a browser extension or agent changes, so that I can start with runs that already exist.
13. As an agent developer, I want the viewer to tell me when the server is offline or a session file has disappeared, so that a stale entry reads as gone rather than as a crash.

### Composing a loop (arena)

14. As a researcher, I want to drag node types onto a canvas, so that I can build a research loop without writing code.
15. As a researcher, I want to connect nodes by dragging between their handles, so that the order of steps is something I draw rather than describe.
16. As a researcher, I want node kinds that match how research actually works — question, plan, search, fetch, analyse, loop, answer — so that I do not have to express a research loop in generic workflow terms.
17. As a researcher, I want to configure a node (prompt, search limit, max rounds) in a side panel, so that I can tune a step without leaving the canvas.
18. As a researcher, I want to insert run variables like `{{goal}}`, `{{results}}` and `{{findings}}` into prompts, so that I stop hand-writing string concatenation.
19. As a researcher, I want a loop node to contain a body and repeat it a number of rounds, so that iteration is a property of one node instead of a tangle of back-edges.
20. As a researcher, I want the canvas to tell me *before* I run that my loop is broken (no input, unreachable node, loop with zero rounds, missing prompt), so that I do not discover it after burning tokens and ten minutes.
21. As a researcher, I want a starter loop already on the canvas, so that my first action is editing something real rather than staring at an empty grid.
22. As a researcher, I want to save a loop to a file and load it back, so that a loop is an artifact I can version with the project.
23. As a researcher, I want to use a loop someone else saved, so that research strategies are shareable as data.
24. As a researcher, I want to set the research question in one place and have every prompt receive it, so that re-running on a new question does not mean editing six nodes.

### Running a loop

25. As a researcher, I want to press run and watch spans appear on the canvas as each node executes, so that I can see where a long run is spending its time while it is still running.
26. As a researcher, I want each node execution to be attributed to the node that produced it, so that when I click a span I can see which part of my design it came from.
27. As a researcher, I want a failed search or fetch to be recorded as a failed span rather than aborting the run, so that one rate-limited query does not destroy a run that is 90% done.
28. As a researcher, I want the run to stop when I stop it, so that a loop that is going nowhere does not spend my budget.
29. As a researcher, I want to cap how many rounds a loop can take, so that a loop cannot spin forever.
30. As a researcher, I want the final answer printed and stored with the run, so that the output is not separate from the trace of how it was produced.
31. As a researcher, I want to run a spec from the CLI without a browser, so that loops are scriptable and can run over SSH.
32. As a researcher, I want to point the CLI at a running server so that the run shows up live in the viewer, or leave it out so that the run works offline.
33. As a researcher, I want the tool to tell me which drivers are available (`pi`, `ketch`) before I run, so that a missing dependency is a clear message instead of a stack trace mid-run.
34. As a researcher, I want to choose the model per run, so that I can try a cheap model for planning and an expensive one for synthesis.

### Comparing and trusting runs

35. As a researcher, I want two runs of the same spec side by side, so that I can tell whether a prompt change helped.
36. As a researcher, I want to see which spec node dominated cost or latency, so that I optimise the step that matters.
37. As a researcher, I want a run's spans to survive a restart as one immutable artifact, so that I can cite a run later.
38. As a researcher, I want to filter or hide a node's descendants, so that I can read one loop round while 400 spans are on screen.

### Capturing from a live agent

39. As an agent developer, I want a pi extension that records spans while the agent works, so that capture needs no file round-trip.
40. As an agent developer, I want true streaming latency from the live extension, so that latency numbers are measured rather than reconstructed from file timestamps.
41. As an agent developer, I want the same viewer for live capture and for arena runs, so that I have one mental model for both.

### Operating it

42. As a developer, I want one command to build, one to test, one to serve, so that onboarding is not archaeology.
43. As a developer, I want CI to run typecheck, tests and build on a clean clone, so that "works on my machine" cannot hide a missing build step.
44. As a developer, I want tests for the runner to use fake drivers, so that CI needs no network and no credentials.
45. As a developer, I want the trace model to be the contract between adapter, server and UI, so that adding a harness means writing one adapter.
46. As a developer, I want the server to have no runtime dependencies beyond Node, so that installing the tool cannot rot.

## Implementation Decisions

### The two models, and why they are separate types

There are two data shapes and they must never be confused:

- **Spec** (`ArenaSpec`) — authored. `SpecNode` (kind, title, prompt, config, maxRounds, canvas position) and `SpecEdge` (`next` or `feedback`). Validation and execution ordering are pure functions over it.
- **Trace** (`Trace`, `Span`) — observed. Flat list of spans forming a tree by `parentId`, with measured `start`/`end`, `status`, `usage`, `content`.

The spec types are deliberately named `Spec*`, not `Graph*`: `GraphNode`/`GraphEdge` already mean the *observed* DAG built from spans for rendering. One is drawn, the other is recorded, and an internal name collision here produced a real compile error during implementation.

The join is `Span.attributes.arenaNodeId`, written by the runner on every span it emits. That single field is what lets the composer highlight "this ran here", and what makes a per-node cost breakdown possible.

### The runner

`runSpec({ spec, goal, drivers, sink, traceId })` executes a spec and emits spans through a **sink**.

- **Drivers are injected**, not imported: a `ModelDriver`, a `SearchDriver`, an optional `FetchDriver`. This keeps the runner testable with fakes (no network in CI) and lets the same spec run against real `pi`/`ketch` locally.
- **A driver failure is a span, not a throw.** A failed search closes its span as `error` and the run continues. The root span closes as `error` if any child failed, so a run with failures never looks clean.
- **Sinks**: an in-memory sink for tests, and a live sink that POSTs each span to the server's live-ingest endpoints. One runner code path for live and offline.
- **Execution order** is topological over `next` edges with input first and output last. Plain topological order is ambiguous — `loop` leads to both `search` and `output` — and the first implementation emitted the answer before the analysis that fed it.
- **Loop semantics**: a `loop` node owns the nodes downstream of it (excluding input/output and nested loops), and runs them `maxRounds` times with a hard cap. Loop-owned nodes are *skipped by the outer walk*; running them in both places silently doubled every loop's work.
- **Parallelism**: within a round, the search node's queries should fan out concurrently rather than sequentially. Today they run one after another (see Known defects).
- **Templates** are `{{name}}` substitution over `{goal, input, queries, results, findings, round}`. Unknown variables are left intact so a typo is visible in the prompt instead of silently becoming empty context.

### The server

One Node `http` server, zero runtime dependencies, serving:

- saved runs (one JSON file per run in `.agentarena/runs/`),
- pi session parsing on demand,
- live ingest: `start` → `span` posts → `finish`,
- SSE at `/api/events` (`run_started`, `spans`, `run_finished`, `run_saved`),
- the built viewer as static files (auto-discovered), so `serve` is one process.

Live ingest must be **idempotent per span id and merge on update**, not replace. A span is opened with a full record and later closed with a patch of `{end, status, attributes}`. (Today the patch replaces the whole span, which erases its kind, name and start — see Known defects.)

### The viewer

React + `@xyflow/react` for the graph, dagre for layout, a Gantt for the timeline, a collapsible tree, and one selection shared across all three via a small external store. Derived values (durations, totals, busy time) are always recomputed from spans, never trusted from the source.

Two behaviours are load-bearing and were both arrived at by measurement rather than taste:

- **Framing**: fitting a whole trace is only the default when the result stays legible. `fitView` cannot express "fit, but not below a floor" (`minZoom` makes it overflow; `maxZoom` only caps zooming in), so the fit ratio is computed and the viewport set explicitly, anchored on the root span. The first frame comes from `onInit`, because `setViewport` before initialization is silently ignored.
- **Layout direction follows shape**: a wide parallel fan-out lays out left-to-right (a pipeline); a deep transcript lays out top-to-bottom (descending text).

### The composer (new)

A fourth view beside graph/timeline/tree, in the same app, so a spec and a trace are edited and read in one place.

- Palette of the seven node kinds; drag to canvas; connect via handles; select for a config panel.
- Edges default to `next`; dragging a connection backwards creates a `feedback` edge (loop close).
- Validation results shown live on the canvas (badge on offending node + a summary strip), using `validateSpec`.
- Spec store: load/save JSON, plus the same in-memory store pattern the viewer uses.
- Run controls: pick the goal, press run, watch spans arrive, stop.
- Run mode overlays the trace on the same canvas: node cards show live status, duration and cost for the current run.
- Graph editing operations (add/connect/delete/move/set-config) live as **pure functions over `ArenaSpec`** so they can be tested without a DOM.

### CLI

`agentarena run <spec.json> --goal "..." [-s http://127.0.0.1:4477] [-m model] [--search cmd] [--no-fetch] [-q]`, plus `agentarena init [file]` (write a starter spec) and `agentarena drivers` (report `pi`/`ketch` availability). Real drivers shell out to the user's own installed tools rather than importing them, so their auth and config are untouched.

## Testing Decisions

**What makes a good test here**: assert external behaviour that a user of the module can observe — spans emitted, ordering, statuses, totals, HTTP responses — never internal call counts or private structure. The one exception is the regression guards below, which assert counts precisely *because* the bug class is silent double work.

**Existing seams, reused (highest first):**

1. `runSpec({ spec, goal, drivers, sink })` — the whole runner behind one function with drivers injected. 18 tests in `packages/arena/test/runner.test.ts` drive it with fake drivers: loop rounds, span nesting, attribution, closed spans, failed query survival, refusal to run an invalid spec, abort. This is the seam the composer's Run button will also use.
2. `startServer({ port: 0, dataDir })` + `fetch` — real HTTP, temp data dir. 11 tests in `packages/server/test/server.test.ts`: health, live lifecycle, store CRUD, session parsing. The composer's run-and-watch flow is tested here.
3. Pure functions over spans/specs (`computeTotals`, `unionDuration`, `validateSpec`, `executionOrder`) — direct unit tests, no I/O. 26 schema tests.
4. Driver output parsing (`parseKetchResults`) — tested against a captured real-world sample, so a format change surfaces as a test failure rather than as zero results at runtime.
5. `pi-trace` adapter against fixture session files — includes the two-clock latency tests, which exist because LLM latency was reported as ~30 ms when it was really ~6 s.

**New seams to add, at the highest available point:**

6. **Spec editing as pure functions** (`addNode`, `connect`, `removeNode`, `setNodeConfig`, `moveNode`) — tested without React. The composer UI then only wires events to these; no DOM tests for graph editing.
7. **Live span merge** — an integration test at the server seam: POST an open span, POST a closing patch, assert the reloaded span kept its kind/name/start and that totals are non-zero. This is the guard for the defect described below.

**Regression guards that must not be deleted** (each encodes a bug that was invisible from the outside):

- loop-body nodes execute exactly once per round (`byNode` counts; `nodesRun` = 1 + 1 + 2×2 + 1),
- output node never precedes the analysis that feeds it,
- `busyMs ≤ durationMs` with overlapping work counted once,
- LLM span latency is seconds-scale, not file-write skew.

## Known defects to fix as part of this work

1. **Live-ingest patch replaces spans.** Closing a span with `{end, status}` overwrites the whole record, so a live-streamed span loses `kind`, `name`, `start`, and all totals read zero. Verified: after a full open + patch close, the stored span was `{id, end, status, traceId}`. This blocks live watching entirely, so it comes first.
2. **Search fan-out is sequential.** Queries within a round are awaited in a loop, so a loop that should show 3 parallel bars shows 3 stacked ones — which misrepresents the very parallelism the viewer exists to show.
3. **Viewer ignores live spans.** `App.tsx` refreshes the run *list* on SSE events but never updates an open trace from `spans` events, so nothing animates during a run.
4. **CLI span ids are not unique across rounds** in a way the store tolerates only because spans are replaced wholesale; ids must be unique per span, not per node.

## Out of Scope

- Hosted or multi-user operation. This is a local tool.
- Remote execution of loops (queues, workers, distributed runs).
- General workflow features: conditionals, typed ports, sub-graphs, retries with backoff, scheduling, triggers.
- Non-research agent authoring (coding agents, chat agents) — the node vocabulary is research-shaped on purpose.
- A second harness adapter beyond pi (the model supports it; the work is not in this spec).
- Authentication, accounts, quotas.
- Editing a run's history (runs are immutable records).

## Further Notes

**Where the project stands today** (so the spec is read against reality, not intent):

- Working, tested, on `main`: trace model + pi adapter (21 tests), local server with live ingest (11 tests), viewer with three linked views on real pi sessions, spec model + validation + ordering (26 tests), runner + real/ fake drivers (18 tests). CI green on a clean clone.
- Not yet built: the composer UI, live watching during a run, run diffing, the pi live-capture extension.
- The runner is proven end to end against real `pi` and `ketch` binaries, and against a synthetic loop pushed through the live-ingest API.

**Deliberate simplifications**, each of which should be revisited only with evidence:

- `{{name}}` substitution rather than a template language — prompts are authored in a textarea, and anything cleverer needs escaping rules and error states the composer cannot show.
- Loops as "backwards edge + maxRounds" rather than a control-flow graph. This covers plan→search→extract→repeat, which is what a research loop is; it is not a general DAG executor.
- One shared context (`goal`, `queries`, `results`, `findings`) flowing forward, rather than per-edge data binding. It is enough for the node vocabulary, and a dataflow engine would dwarf the feature.
- Shelling out to `pi`/`ketch` rather than importing them, so their auth and configuration stay the user's.

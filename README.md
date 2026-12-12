# agentarena

Trace, visualise, and eventually *compose* agent behaviour.

Two things live here and they share one model:

1. **A trace viewer** that shows what an agent actually did — as a graph, a
   timeline, and a tree, all linked by one selection.
2. **Agent Arena** — a drag-and-drop composer for research agent loops, so the
   loop you designed and the loop that ran are described by the same data.

Status: the viewer works on real pi sessions today. The arena is next.

## Why another trace viewer

Because agent runs are usually inspected as a wall of chat. That loses exactly
the information you need when a run goes wrong:

- **Latency is invisible.** A run that took 38 minutes looks like 150 messages.
  Here, LLM calls and tool calls have real measured durations.
- **Parallelism is invisible.** Three tools fired at once read as three
  sequential lines. The timeline shows them overlapping.
- **Structure is invisible.** Which tool call belonged to which thought? The
  tree and graph both answer that.
- **Cost is invisible.** Token and dollar totals are on the top bar.

## What it looks like

Three views of the same trace, sharing one selection:

| view | answers |
| --- | --- |
| **graph** | what is the shape of the run? (layered DAG, dagre) |
| **timeline** | when did things happen, and what overlapped? (Gantt) |
| **tree** | what nested under what? (collapsible transcript) |

Click a span anywhere and it highlights everywhere, with a detail panel showing
content blocks, usage, and attributes.

## Quick start

```bash
pnpm install
pnpm build

# in a project directory you want traces for
node /path/to/agentarena/packages/server/dist/cli.js serve
```

Then open <http://127.0.0.1:4477>. The left rail lists saved runs and every pi
session found under `~/.pi/agent/sessions`.

### Against your own pi sessions

The viewer reads pi's session files directly — no extension required:

```bash
agentarena serve            # then pick a session in the sidebar
```

Or inspect one file from the CLI:

```bash
curl -s -X POST localhost:4477/api/sessions/load \
  -H 'content-type: application/json' \
  -d '{"file":"/home/you/.pi/agent/sessions/--home-you-proj--/2026-11-28T10-56-02-419Z_abc.jsonl"}'
```

## Architecture

```
packages/schema        the trace model: spans, trees, graphs, totals, validation
packages/pi-trace      pi session JSONL → trace (adapter + session discovery)
packages/claude-trace  Claude Code transcript JSONL → trace (second harness)
packages/server        local trace server: ingest, store, serve, SSE
apps/viewer            React + xyflow UI (graph / timeline / tree / detail)
```

The trace model is the contract. Anything that can emit spans can be visualised,
which is what makes the arena possible: a loop run emits the same spans a pi
session does, and so can a harness that is not pi at all — it pushes a trace over
`POST /api/runs` (`docs/TRACE-PROTOCOL.md`, `agentarena emit`).

### Spans

A span is one unit of work with a kind, a parent, and a measured interval:

```ts
{ id, traceId, parentId, kind, name, start, end, status,
  attributes?, content?, usage?, model?, provider?, tags?, errorMessage? }
```

`kind` follows the OpenTelemetry GenAI vocabulary (`agent`, `llm`, `tool`,
`retrieval`, `embedding`) plus a few UI-oriented kinds (`thinking`, `message`,
`loop`, `node`).

Derived values are always recomputed from spans, never trusted from the source:

- `durationMs` — wall clock across the trace
- `busyMs` — **union** of working intervals, so parallel tools contribute
  wall-clock time rather than their sum (this is why `busyMs ≤ durationMs`)
- `totalTokens`, `cost` — summed from span usage

## Measuring latency honestly

This is the one genuinely tricky part, and it is easy to get wrong in a way that
looks plausible.

pi session files carry **two clocks**:

| clock | written when | for an assistant message |
| --- | --- | --- |
| `entry.timestamp` (ISO) | entry persisted | response **arrived** |
| `message.timestamp` (ms) | message object created | request **started** |

So:

- **LLM latency** = `assistant.entry.timestamp − parent.entry.timestamp`
- **Tool latency** = `toolResult.entry.timestamp − assistant.message.timestamp`

Getting these mixed up produces sub-100ms "latencies" that look like fast
inference and are actually just the skew between two file writes. The tests in
`packages/pi-trace/test/adapt.test.ts` assert seconds-scale LLM latency on a
fixture for exactly this reason.

A live capture extension will record true streaming latency via
`tool_execution_end`/`turn_end` events, which no file-based adapter can recover.

## A second harness

`packages/claude-trace` reads Claude Code's transcripts (`~/.claude/projects/*/*.jsonl`)
and emits the same spans, to show that the trace model is the contract rather than
a pi-shaped accident. It polls, adapts incrementally, and pushes whole traces to
`POST /api/runs`, so nothing in the server or the viewer changed to support it:

```bash
node packages/claude-trace/dist/cli.js list  --root ~/.claude/projects   # what is on disk
node packages/claude-trace/dist/cli.js show  --root ~/.claude/projects   # newest session
node packages/claude-trace/dist/cli.js watch --root ~/.claude/projects   # push to :4477
```

The mapping — what survives, what cannot, and the four readings that were wrong on
the first pass — is in [`docs/ADAPTER-CLAUDE-CODE.md`](docs/ADAPTER-CLAUDE-CODE.md).
The short version: request latency is recoverable — an assistant record's
`parentUuid` reaches the record that triggered the request, which recovers a
median 7.6s per call over the naive block-to-block width (1.9s–111.6s measured) —
while streaming time and cost are not, and the harness name is marked `unknown` in
`source` because the schema's enum is closed.

## Development

```bash
pnpm test        # schema + pi-trace + claude-trace + server + viewer
pnpm typecheck
pnpm dev         # server on :4477 + viewer on :5173 (proxied)

cargo test --manifest-path agentarena-core/Cargo.toml    # core model
cargo test --manifest-path agentarena/Cargo.toml         # binary + trace server
```

Data lives in `.agentarena/` (gitignored): one JSON file per run plus live SSE
state.

## API

| endpoint | purpose |
| --- | --- |
| `GET /api/sessions` | list pi session files (newest first) |
| `GET /api/sessions/newest?cwd=` | newest session for a cwd |
| `POST /api/sessions/load` | parse a session file → trace |
| `GET /api/runs` | list saved runs |
| `GET /api/runs/:id` | one trace |
| `POST /api/runs` | save a whole trace (how any harness pushes — see `docs/TRACE-PROTOCOL.md`) |
| `POST /api/runs/live/start` | begin a live run |
| `POST /api/runs/:id/spans` | append spans (single or array) |
| `POST /api/runs/live/finish` | persist a live run |
| `GET /api/events` | SSE: `run_started`, `spans`, `run_finished`, `run_saved` |

The live ingest path is what the arena will use: a loop run opens a live run,
streams a span per node execution, and the viewer updates as it goes.

## Roadmap

- [x] trace model + pi adapter with measured durations
- [x] second-harness adapter (Claude Code) over the same model
- [x] local server with live span ingest
- [x] graph / timeline / tree viewer with shared selection
- [ ] pi extension for live capture with true streaming latency
- [ ] arena: drag-and-drop loop composer over the same span model
- [ ] run a composed loop and watch it stream into the viewer

## License

MIT

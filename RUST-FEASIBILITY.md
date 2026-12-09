# Rewriting agentarena as a native Rust app — feasibility report

**Question.** Can agentarena become a native Rust application, so the owner can see every agent in
the environment and the instruction tree they run under, live?

**Verdict.** Yes for the watching half, no for the composing half. Concretely: **(b) a Rust core
with a TUI frontend, keeping today's TypeScript viewer as one of its clients.** A fully native GUI
(egui/iced) is rejected on measured grounds, not taste. A proof of concept is in `rust-poc/` and it
does the job the owner asked for: 1.6 MB binary, 40 MB RSS, 1% of one core, whole-environment
session tree plus live agent roster, first frame in 152 ms, a new turn on screen 57–60 ms after the
agent writes it.

Everything numeric below was measured on this machine against the real session store on
2026-12-08. Commands to reproduce are given where the measurement is load-bearing.

---

## 1. What agentarena does today

6,232 lines of TypeScript across five packages. The dependency graph is unusually clean — `schema`
depends on nothing, `pi-trace` depends on `schema`, `server` depends on both, `viewer` depends on
`schema` only. This matters: the pure part is already separable from the display part.

| path | lines | what it does |
| --- | ---: | --- |
| `packages/schema/src/tree.ts` | 364 | forest build, depth, lanes, DAG projection, validation |
| `packages/schema/src/arena.ts` | 261 | spec model: `addNode`/`connect`/`removeNode`/`setNodeConfig`/`moveNode` |
| `packages/schema/src/types.ts` | 186 | `Span`, `Trace`, `SpanUsage`, `SpanStatus` |
| `packages/pi-trace/src/adapt.ts` | 732 | pi session JSONL → canonical `Span` tree |
| `packages/pi-trace/src/discover.ts` | 139 | find session files, stat them, list newest |
| `packages/server/src/server.ts` | 414 | `node:http` server: run storage, session load, SSE |
| `packages/arena/src/runner.ts` | 362 | the arena loop runner, drivers injected |
| `apps/viewer/src/**` | 1,648 | React: graph, timeline, tree, detail panel, sidebar |

### How it reads sessions

`discover.ts` lists `~/.pi/agent/sessions/--<encoded-cwd>--/<timestamp>_<id>.jsonl`, stats each file
(cheap, no parse), and decodes the directory name only as a *guess*; the true cwd comes from the
file header. `adapt.ts` then parses and maps:

- one root `agent` span per session;
- conversation entries 1:1 onto spans, parented by `parentId`, "so branches and compactions keep
  their real structure" (its own comment);
- assistant message → `llm` span; thinking/text blocks → zero-width child spans;
- tool result → `tool` span child of the requesting assistant message, duration defined as
  "time from response to result", clamped non-negative.

That last clause is worth pausing on, because it is the adapter working around a data problem that
does not exist. Measured on a real session, the gap between an assistant entry's timestamp and its
message timestamp is 6653 ms where the message carries `durationMs: 6645`; and for tool results the
entry gap is 0–2 ms where `durationMs` is 2119, 73, 40. So the JSONL carries an **authoritative
per-message duration** that the adapter does not use, and derives a worse number from two clock
readings instead. A rewrite gets to delete this class of code.

### How it renders, and what it actually renders

The viewer is a three-view shell over one selection: graph (`@xyflow/react` + `@dagrejs/dagre`
layered DAG), timeline (Gantt), tree (collapsible transcript). **There is no drag-and-drop anywhere
in the code** — `grep -rn "dnd|draggable|onDrag|react-dnd|dnd-kit"` across `apps/` and `packages/`
returns nothing. The composer is specified (`docs/spec-agent-arena.md`, user stories 14–15, "Palette
of the seven node kinds; drag to canvas; connect via handles") and the `arena` package already
implements its data operations as pure functions, but the UI does not exist yet.

### "Real time" today means something narrower

There is no file watching at all — `grep -rn "fs.watch|watchFile|chokidar"` returns nothing. What
exists is SSE (`/api/events`) broadcast only from the *live span ingest* endpoints
(`run_started`, `spans`, `run_finished`, `run_saved`) for runs that an agent POSTs into the server.
pi sessions are read on demand: `Sidebar` click → `POST /api/sessions/load` → full re-parse. The
viewer's `subscribe` handler deliberately refreshes only the run list, with the comment "trace
reloads stay explicit so a live run cannot swap the graph out from under whoever is reading it."

So: agentarena today is a **trace inspector**, not a **live environment monitor**. That is the gap
between it and the owner's stated goal, and it is a bigger gap than the language.

---

## 2. What "all environment agents in real time" actually requires

I tried to enumerate every source that can answer "which agents exist right now, and what are they
doing". Four exist, and none of them is sufficient alone.

### 2.1 pi session files (the data plane)

`~/.pi/agent/sessions/**/*.jsonl`, append-only, one JSON object per line. Verified shape:

```
header: {"type":"session","version":3,"id":"01a255fd-…","timestamp":"…","cwd":"/home/x/work"}
message:{"type":"message","id":"…","parentId":"…"|null,"timestamp":"…","message":{…}}
```

`message.role` ∈ user / assistant / toolResult / system. Assistant messages carry `model`,
`provider`, `stopReason`, `thinkingLevel`, `durationMs`, and `usage{input,output,cacheRead,cacheWrite,
reasoning,totalTokens,cost{…,total,totalFromProvider}}`. Assistant `content` is a block array of
`text` / `thinking` / `toolCall` / `image` — measured block counts in one 4.2 MB session: text 636,
thinking 218, toolCall 526, image 9.

This source is excellent and complete for *what an agent did*. It is bad at two things, and both are
fatal for "all agents":

- **It lags.** The file appears at session start but the interesting lines arrive with the first
  turn. An agent that is booting is invisible.
- **It does not say who is who.** I checked all 33 session headers: keys are exactly
  `[cwd, id, timestamp, type, version]`. There is **no `parentSession` field anywhere in the real
  store**, so sub-agent linkage cannot be recovered from session files. The spec's claim that
  parent linkage lives in the session is not true of the data on disk.

### 2.2 Orca's roster (the control plane)

`orca orchestration worker-list --json` returns every dispatched worker with `dispatchId`, `taskId`,
`state`, `outcome`, `liveness` (`live` / `exited`), `agent` (`pi/soclaas/x-test-2`), `workspace`,
`terminal`, `host`. Cost: **206 ms** per call. The same data straight out of
`~/.orca/orchestration.db` costs **0.16 ms** (worker_dispatches) / **0.03 ms** (tasks) — a 1000×
difference, but the DB schema is internal and versioned (`worker_dock_*` triggers, `runtime_epoch`),
so the CLI is the contract worth binding to. On a 2 s poll behind a worker thread, 206 ms is
invisible.

This is the only source that knows about an agent *before* it writes a session line, and it is the
only source that will still know about it after it exits.

### 2.3 The instruction tree (the thing the owner actually wants)

This is the part with no existing home. "The agent tree of instructions" is: for each running agent,
which role prompt, which skills, which project instructions, which model and thinking level — and
how those nest from coordinator down to sub-worker.

Live agents carry it on their command line, and it is recoverable today:

```
/home/…/bin/orca-provider-exec … -- /home/…/.local/bin/pi --mode rpc
  --append-system-prompt /home/…/.orca/acp-instructions/7b97a9ed….md
  --skill /home/…/native-chat-visuals/skills
  --extension /home/…/orca-background-work.ts
  --session /home/…/.pi/agent/sessions/--home-haojunsecondbrain-.orca-bots-small-fish-delegate--/2026-12-07T08-35-34-408Z_01a24fa4-….jsonl
```

Those role prompt files are real and readable (11 files, 374 KB total; the first line names the role —
"You are small fish delegate, a bot that runs in Orca"). So a viewer can show *role → skills →
session → workspace* per live process with no cooperation from anyone.

**But the nesting is not recorded.** In this environment's `orchestration.db`, `tasks.parent_id` is
NULL for 7/7 rows, `dispatch_contexts.depth` is 1 for all, `creator_dispatch_id` is NULL for all, and
`last_heartbeat_at` is NULL for all. The columns for a delegation tree exist and are documented in
the schema comments; nothing is currently populating them, because every worker here was dispatched
directly by a coordinator rather than by another worker. So:

> **A faithful "agent tree of instructions" cannot be built from today's data. Level 2 of the tree
> (coordinator → this worker) is only inferable by comparing each process's role/skills, and level 3+
> cannot be inferred at all.**

This is the single most important finding in this report, and it is language-independent. Rust does
not fix it. Either Orca starts recording lineage (it has the columns), or the viewer shows a *flat
roster grouped by run* and says so honestly. My PoC does the latter, and marks the tree edge it
cannot see rather than inventing one.

### 2.4 `/proc` (best-effort correlation)

Two dead ends worth recording so nobody repeats them:

- Mapping process → session by scanning `/proc/*/fd` for an open `.jsonl` finds **0** matches on this
  host: pi opens, appends and closes per write, so the descriptor is almost never held.
- Mapping by `--session` in the command line works only for the structured-session path: of 19 live
  pi processes, **2** carried `--session`. The rest are spawned by a wrapper that omits it.

Process inspection is therefore a *decorator* (it can supply role prompt + skills for some agents)
and never the primary key. The join key that always works is the **workspace + start time** from the
session header, cross-referenced with the Orca roster.

### 2.5 What this means for the architecture

The product is a **joiner over streams with different latencies**:

| source | latency | gives | fails at |
| --- | --- | --- | --- |
| `notify` on session dirs | ~50 ms | full trace, tokens, cost, errors | booting/exited agents |
| Orca worker-list poll | 0–2 s | existence, model, liveness, workspace | no trace |
| `/proc` cmdline sweep | 0–1 s | role prompt, skills, flags | most agents omit flags |
| `orchestration.db` | 0.2 ms (read) | run/task/depth columns | currently unfilled |

Any implementation — TS or Rust — has to be an incremental tail-reader with several cheap pollers and
one merge. The shape is forced by the data. Only the cost of the shape is up for grabs.

---

## 3. Rust fit

### 3.1 What maps well (built and measured in `rust-poc/`)

**JSONL tail-parsing.** The core problem is not "parse a 4 MB file", it is "notice that 900 bytes were
appended, 40 times a second, across 33 files, without re-reading". The PoC's `Session::refresh()`
keeps `offset` + a `pending` buffer and reads only from `offset + pending.len()`. Handling the three
awkward cases is where the real work is, and Rust makes all three explicit:

1. a *partial line* at EOF (a live agent caught mid-write) must be buffered, never counted as bad;
2. a file that *shrank* (rotation) must reset and recompute totals rather than accumulate;
3. a line that is simply malformed must increment a counter, not kill the stream.

Both bugs that the tests found were in exactly this logic — one seeked to `offset` instead of
`offset + pending.len()` and silently duplicated a line when it completed; one derived `short_id()`
from the wrong end of the UUID. Six integration tests cover these (`rust-poc/tests/incremental.rs`).
In TypeScript the same logic is equally writable; what Rust buys is that the borrow checker forces
you to decide who owns the buffer during mutation, which is where both bugs were.

Measured, release build, this real store (33 sessions, 19 MB, 6,870 entries):

| operation | Rust | Node |
| --- | ---: | ---: |
| cold scan, everything | **111–140 ms** | 183–228 ms |
| warm rescan, nothing changed | **0.22–0.24 ms** | 1 ms (stat only) |
| memory, TUI running | **40 MB RSS** | node + browser tab |

**Event-driven redraw.** `notify` (inotify) delivers filesystem events; the loop is
`tick(250ms)` | `fs event` | `key`, so the screen updates because something happened, not because a
60 Hz compositor asked. A 3-record turn (user + assistant + toolResult) is on screen **57–60 ms**
after it is written. This is the whole point: the cost of redness is zero, so you can afford to
auto-follow the live agent.

**Rendering a long tree.** `ratatui` is a retained *frame* over immediate-mode widgets, which fits a
tree view that must repaint 200 rows per keystroke. My PoC re-projects the raw `parentId` chain into
`(turn, step)` rows — see §5 — and scrolls 1,200 entries without a hitch.

**Distribution.** `cargo build --release` produced a **1.6 MB** static-ish binary in 13.5 s cold /
1.7 s incremental, from 6 direct dependencies. Compare: `pnpm install` + `pnpm build` + a 480 KB JS
bundle (154 KB gzipped) + Node 22. For a tool whose documented selling point is "works offline, trust
nothing, no accounts", a single binary you can `scp` is a real feature, not a vanity metric.

**Type-level fit for the schema.** `Span`/`Trace` are serde structs and nothing more; the 848 lines of
pure `schema` logic (forest, depth, lanes, DAG, validation) port mechanically. No trait gymnastics.

### 3.2 What is painful

**Native GUI is not merely harder here, it does not build.** I tried. `eframe 0.38` (egui) with glow
and default fonts resolves to **245 crates** and then fails:

```
error: The platform you're compiling for is not supported by winit
```

This host is headless (`DISPLAY=` and `WAYLAND_DISPLAY=` both empty, `XDG_SESSION_TYPE=tty`), has no
`pkg-config`, no `libx11-dev`, no `libxkbcommon-dev`, no Xvfb, and no passwordless sudo. So a native
GUI cannot be compiled *or verified* in the environment this tool is developed and run in, while a
TUI built from 6 crates runs over SSH on the first try. That is a concrete disqualifier for egui/iced
as the primary surface, independent of any aesthetic argument.

**The drag-and-drop composer is the genuine risk area.** Three reasons, in order of severity:

1. Canvas graph editing is the one thing React's ecosystem has already solved here —
   `@xyflow/react` is in `package.json`, handles/edges/drag are free, and `packages/schema/src/arena.ts`
   already exposes every mutation as a pure function, so the composer UI is "wire events to
   functions". Re-buying that in `egui` means writing hit-testing, edge dragging, connection
   validation, z-order, and a config panel — and it cannot even be compiled on this host (§3.2).
2. Immediate-mode GUI redraws the whole canvas on every mouse move; a spec graph with 20 nodes is
   fine, but the code to make it *feel* like a canvas (snap, hover, ghost edge) is real work that
   React does for free.
3. The composer is a **design surface**, not a monitoring surface. It is used in bursts, at a desk,
   with a mouse. The live monitor is used all day, often over SSH. They should not share a renderer.

**Iteration cost.** The viewer is 1,648 lines of TSX; a ratatui equivalent of the same three panes is
comparable in line count but every change recompiles. Measured: 1.7 s incremental, which is fine, but
12× slower than Vite HMR. For UI polish work on the composer this is a real tax.

**One thing Rust made *easier*.** The `Span` duration problem from §1 disappears: read
`message.durationMs`, done. And the parent-chain problem from §5 turned out to be a design bug the
TypeScript viewer also has but hides by defaulting to the timeline — Rust's explicit row projection
made it obvious.

---

## 4. Verdict

**Recommendation: (b) Rust core, TUI as the primary frontend, today's web viewer kept as a second
client.**

Specifically:

```
agentarena-core (crate)          session watcher + incremental parser + Orca roster
                                 + instruction-tree resolver + turn projection
   ├── agentarena (bin)          TUI. `agentarena` — the live monitor. Default.
   └── agentarena --serve        same binary, JSON + SSE on 127.0.0.1:4477
                                 (drop-in for today's /api/sessions, /api/runs, /api/events)
apps/viewer (unchanged)          React. The arena composer, when it gets built.
```

### Why (a) full native Rust is not recommended

It loses the composer — the half of the product that needs a mouse, a canvas, and an ecosystem that
already has the canvas. And "native GUI" here means egui/iced, which cannot even be compiled on the
development host (§3.2). Full native would mean hand-writing a graph editor in an immediate-mode
toolkit that is harder to verify than the tool it replaces.

### Why (c) stay TypeScript is not recommended

It is defensible today (183–228 ms to re-parse everything is not a crisis at 33 sessions) but it
loses on the three things the owner actually asked for:

- **Real time.** Node can watch files too, but the honest incremental design is what makes the
  viewer free to auto-follow, and the PoC shows a 0.22 ms warm rescan against 183 ms. At 300 agents
  × 10 MB the TS approach either re-parses (seconds, jank) or reimplements the same offset logic —
  at which point the only difference is the runtime's cost per byte.
- **"All env agents".** A terminal tool that costs 40 MB and 1% of a core can be left running
  forever and works over SSH, which is where agents are watched. A node server plus a browser tab is
  a thing you open deliberately.
- **Distribution.** 1.6 MB binary vs pnpm workspace + Node 22 + 480 KB bundle.

And it *wastes* what already exists: the 848 lines of pure `schema` logic are the only part that must
be duplicated, and it is mechanical, with 219 lines of tests in `packages/schema/test/tree.test.ts` to
port alongside.

### The deciding reason

The owner's goal — every agent in the environment, and the instruction tree, in real time — is a
**monitoring** product. Monitoring wants a process that is cheap enough to always be running, starts
in a terminal, and redraws on change. That is a TUI, and it is the one surface that builds and runs
in this environment. The composer is a separate **authoring** product that wants React, and already
has its ecosystem and half its logic written.

Splitting them along that line is what makes the whole thing tractable. Trying to make one renderer
do both is what makes it not.

---

## 5. Proof of concept — `rust-poc/`

2101 lines including tests, 6 direct dependencies, `cargo build` and `cargo test` pass (8/8).

```
rust-poc/
  Cargo.toml
  src/session.rs    JSONL model, incremental tail parser, Store (scan/merge/prune)   639
  src/orca.rs       Orca roster poller on its own thread, JSON contract testable    203
  src/ui.rs         three-pane render: agents | turn tree | step detail             728
  src/main.rs       event loop: notify + 250ms tick + keys, `--root`, `--check`     287
  src/lib.rs        module root so parser/projection are testable headlessly          10
  tests/incremental.rs  6 integration tests on partial lines, rotation, projection  234
```

```
 agentarena native poc                       33 agents · 4 live · 9.3M tok · $3.17 · 3460 tools · 140 err
┌ agents ────────────────────────┐┌ tree · agentarena-improver · 284 entries ──────────────────────────┐┌ step ─────────────────┐
│● agentarena-impr…thinking    58││   · model → x-test-2                                               ││other model_change     │
│  66a0cb 1069 entries · 1d      ││     └ bash result · # Evaluation cases, results, and policy  17ms  ││                       │
│○ big-environment…turn done   1.││   ⚙ → bash cd /home/haojunsecondbrain/orca/workspaces/agent… 1m05s ││                       │
│  8b4e10 1208 entries · 1d      ││     └ bash result · 1 packages/server/src/index.ts           52ms  ││                       │
│ dispatched 5 live · 7 known    ││   ⚙ → bash cd /home/haojunsecondbrain/orca/workspaces/agent…  6.9s ││                       │
│● x-test-2     ready   agentaren││     └ bash result · import { createServer, type IncomingMes…  13ms ││                       │
│● x-test-1     ready   fbb45e71-││   ⚙ → bash cd /home/haojunsecondbrain/orca/workspaces/agent… 21.4s ││                       │
└────────────────────────────────┘└────────────────────────────────────────────────────────────────────┘└───────────────────────┘
 ↑↓ move · tab pane · ⏎ fold · f follow · r rescan · q quit    [41 scans · 2032 fs events · orca 7 dispatched]
```

The header-vs-roster mismatch in that frame (**4 live** sessions, **5 live** workers) is the product
thesis in one line: one dispatched worker had not written a session line yet, so a session-only viewer
cannot see it. That is why the roster is a separate source and is pinned to the pane rather than
scrolled below 33 sessions.

### Two findings the PoC produced that the report would not have

**The parent chain is a ladder, not a tree.** Across all 33 sessions (6,870 entries):
`maxFanout = 1`, `branchingNodes = 0`, deepest chain **1,206**. Every session is a pure list. A
1:1 `parentId` render is therefore 1,206 levels of indentation — which is why the TS viewer defaults
traces over 120 spans to the *timeline*, and why its graph view produces a good-looking but
uninformative 159,000-pixel vertical column (measured with dagre at the viewer's real node size:
1,206 nodes → 1,747 ms layout).

What *is* parallel is tool calls within one assistant message: of 3,240 assistant messages, 386 carry
2–4 tool calls. So the real structure is **(prompt → steps → parallel tool calls)**, which the
`parentId` chain does not express. The PoC re-projects the chain into `turn N · M steps` with `↳`
where the parent departs from the previous entry, and that is both correct and legible. For the
TypeScript app this is a bug report: its tree view indents 1,200 levels and its graph view is the
most expensive way to draw a line.

**Idle agents are indistinguishable from dead ones without the roster.** `activity()` in the TUI is
derived from the last entry: `thinking` for an assistant message, `tool` for a tool result, `turn done`
for a user prompt. An agent that finished is `turn done`; an agent that is *waiting to be woken* is
also `turn done`. Only `liveness` from Orca separates them.

### Reproduce

```bash
cd rust-poc
cargo build --release
./target/release/agentarena-poc              # live TUI over ~/.pi/agent/sessions
./target/release/agentarena-poc --check      # one-shot stats, no TUI (scriptable)
./target/release/agentarena-poc --root DIR   # watch a different store
AGENTARENA_NO_ORCA=1 ./target/release/…      # session view only
cargo test                                   # 8 tests
```

---

## 6. If this is accepted, the work

Ordered by value per unit of risk, each step independently shippable:

1. **`agentarena-core` crate** — port `session.rs` (already done, 639 lines + tests), then `adapt.ts`'s
   mapping and `schema/tree.ts`'s projections. Port `tree.test.ts` with them; that suite is the
   contract. *~1,500 lines, low risk, mechanical.*
2. **`--serve` on the same binary** — reimplement `/api/sessions`, `/api/sessions/load`, `/api/runs`,
   `/api/events` with `axum` or even `tiny_http`. Today's React viewer then runs against it
   unchanged, which proves the port before the composer is touched. *~400 lines, low risk.*
3. **Fix the data model, not the renderer** — stop deriving durations from timestamps (use
   `message.durationMs`); project `(turn, step, parallel tool calls)` instead of indenting the
   `parentId` chain. *Small diff, large legibility win, applies to both frontends.*
4. **Ask Orca to populate `dispatch_contexts.creator_dispatch_id` / `depth` / `last_heartbeat_at`.**
   The columns and their semantics already exist; nothing fills them. Until they are filled, the
   instruction tree is flat and the viewer must say so. **This is the only true blocker to the
   owner's goal, and it is not a Rust problem.**
5. **Composer, in React, later** — against `--serve`. Keep `schema/src/arena.ts` in TS (pure
   functions, already tested, 261 lines) and let Rust serve the runs it produces. Duplication here is
   cheaper than rewriting a canvas in an immediate-mode toolkit that cannot be built on this host.

Deliberately **not** recommended: an egui/iced frontend (cannot compile here — §3.2); reading
`orchestration.db` directly (0.16 ms is tempting, but the schema is internal and the CLI is the
contract); inferring the delegation tree from process command lines (2 of 19 processes carried the
needed flags — §2.4).

---

## Appendix: measurements

All on 2026-12-08, this host, this real store (33 sessions / 19 MB / 6,870 entries) unless noted.

| measurement | value |
| --- | --- |
| Rust release cold scan (parse everything) | 111–140 ms |
| Rust warm rescan (nothing changed) | 0.22–0.24 ms |
| Node full re-parse of same store | 183–228 ms |
| Node stat-only pass | 1 ms |
| TUI first frame | 152 ms |
| New 3-record turn → on screen | 57–60 ms |
| TUI RSS / threads / CPU | 40 MB / 2 / 1.0% of one core |
| Release binary size / build | 1,695,664 B / 13.5 s cold, 1.7 s incr. |
| Direct deps | ratatui 0.29, crossterm 0.28, notify 8, serde_json 1, chrono 0.4, unicode-width 0.2 |
| `orca orchestration worker-list --json` | 206 ms |
| sqlite `worker_dispatches` / `tasks` read | 0.16 ms / 0.03 ms |
| egui/eframe 0.38 dependency tree | 245 crates |
| egui build result | **fails**: `The platform you're compiling for is not supported by winit` |
| dagre layout, 1,206 nodes (viewer node size) | 1,747 ms → 159.1 k px canvas |
| TS source | 6,232 lines / 5 packages |
| viewer bundle | 479.94 kB (154.42 kB gzip) |
| sessions that are pure chains | **33 / 33** (max fanout 1, deepest 1,206) |
| assistant msgs with 2–4 parallel tool calls | 386 / 3,240 |
| live pi processes / those with `--session` | 19 / 2 |
| processes holding a session `.jsonl` open | 0 |
| `tasks.parent_id` populated | 0 / 7 |

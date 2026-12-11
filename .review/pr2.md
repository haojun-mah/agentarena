#2  feat: Rust feasibility report + native viewer proof of concept
head: agentarena/rust-poc -> main

## What this is

A feasibility report (`RUST-FEASIBILITY.md`) answering one question: can agentarena become a native
Rust app, so the owner can see **every agent in the environment and the instruction tree they run
under, live**? Plus a working proof of concept in `rust-poc/` for the half the report says is
warranted.

**Verdict: (b) a Rust core with a ratatui TUI as the primary frontend, keeping today's web viewer as
a second client for the arena composer.**

## Why not the other two

**(a) Full native Rust — rejected on measured grounds.** `eframe 0.38` (egui) resolves to 245 crates
and then fails to build: `error: The platform you're compiling for is not supported by winit`. This
host is headless (`DISPLAY=` and `WAYLAND_DISPLAY=` empty), has no `pkg-config` or X11/Wayland dev
headers and no Xvfb, so a native GUI cannot be compiled *or verified* here — while the TUI builds
from 6 crates and runs over SSH first try. The drag-and-drop composer also wants a canvas, and
`@xyflow/react` already is that canvas.

**(c) Stay TypeScript — defensible but loses the goal.** 183–228 ms to re-parse the whole store is not
a crisis at 33 sessions, but the goal is an always-on monitor (a terminal process costing 40 MB and
1% of a core, not a node server plus a browser tab), and this is the surface that builds and runs in
this environment.

## What the PoC proves (the watching half)

1.6 MB binary, 40 MB RSS, 2 threads, 1% of one core. Cold scan of this real store (33 sessions,
19 MB, 6,870 entries) **111–140 ms**; warm rescan **0.22 ms**; first frame **152 ms**; a new
3-record turn on screen **57–60 ms** after the agent writes it. 8 tests pass — 6 integration tests on
the incremental parser's three genuinely awkward cases (partial line at EOF, file rotation, malformed
line) plus 2 on the Orca JSON contract.

```
 agentarena native poc                       33 agents · 4 live · 9.3M tok · $3.17 · 3460 tools · 140 err
┌ agents ────────────────────────┐┌ tree · agentarena-improver · 284 entries ──────────────────────────┐
│● agentarena-impr…thinking    58││   · model → x-test-2                                               │
│  66a0cb 1069 entries · 1d      ││     └ bash result · # Evaluation cases, results, and policy  17ms  │
│○ big-environment…turn done   1.││   ⚙ → bash cd /home/haojunsecondbrain/orca/workspaces/agent… 1m05s │
│ dispatched 5 live · 7 known    ││     └ bash result · 1 packages/server/src/index.ts           52ms  │
│● x-test-2     ready   agentaren││   ⚙ → bash cd /home/haojunsecondbrain/orca/workspaces/agent…  6.9s │
└────────────────────────────────┘└────────────────────────────────────────────────────────────────────┘
 ↑↓ move · tab pane · ⏎ fold · f follow · r rescan · q quit    [41 scans · 2032 fs events · orca 7 dispatched]
```

The header saying **4 live** pi sessions while the roster says **5 live** workers is the product
thesis in one frame: one dispatched worker had not written a session line yet. Hence two sources — a
`notify`-driven incremental tail reader over the JSONL store, and an `orca orchestration worker-list`
poll on its own thread.

## Two findings that changed the design

**The parent chain is a ladder, not a tree.** Across all 33 sessions: `maxFanout = 1`,
`branchingNodes = 0`, deepest chain **1,206**. A 1:1 `parentId` render is 1,206 levels of indentation
— which is why the current viewer defaults traces over 120 spans to the timeline, and why its graph
view draws a 159,000-pixel vertical column (dagre at the viewer's real node size: 1,206 nodes →
1,747 ms). What *is* parallel is tool calls inside one assistant message: 386 of 3,240 carry 2–4. So
the PoC projects `(turn, step)` rows instead, with `↳` where the parent departs from the previous
entry.

**Messages carry an authoritative `durationMs` the TS adapter does not use.** Measured on a real
session: entry-timestamp gap 6653 ms against `durationMs: 6645`; tool results have gaps of 0–2 ms
against durations of 2119, 73, 40. `packages/pi-trace/src/adapt.ts` derives a worse number from two
clock readings and clamps it non-negative. A rewrite gets to delete that class of code.

## The finding that matters most, and is not about Rust

> The instruction tree cannot be built from today's data.

`tasks.parent_id` is NULL for 7/7 rows; `dispatch_contexts.depth` is 1 and `creator_dispatch_id` and
`last_heartbeat_at` are NULL for all rows. The columns and their semantics already exist in Orca's
schema (documented in its own comments) but nothing populates them, because every worker here was
dispatched directly by a coordinator. Session headers have no `parentSession` field either (all 33
checked: keys are exactly `cwd, id, timestamp, type, version`), and process inspection is a
best-effort decorator at most — 2 of 19 live pi processes carried `--session`, and **0** held a
session `.jsonl` open.

So the viewer can honestly show a flat roster grouped by run, plus role/skills per process where the
flags are present. It cannot show level 3+ nesting, and it should say so rather than invent one. The
PoC does that.

## What is left

`RUST-FEASIBILITY.md` §6 orders the follow-up work: port `session.rs` + `adapt.ts` mapping +
`schema/tree.ts` projections into an `agentarena-core` crate (~1,500 lines, mechanical, `tree.test.ts`
is the contract), then `--serve` on the same binary so today's React viewer runs unchanged against it
(~400 lines), then fix the turn/duration model in both frontends, then ask Orca to populate
`creator_dispatch_id` / `depth` / `last_heartbeat_at`.

The existing TypeScript app is **untouched** by this PR — the only changes are the report and the new
`rust-poc/` directory.

## Verify

```bash
cd rust-poc && cargo build --release && cargo test
./target/release/agentarena-poc --check     # one-shot stats, scriptable
./target/release/agentarena-poc             # live TUI
```


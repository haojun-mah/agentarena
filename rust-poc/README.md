# agentarena-poc

A minimal native viewer: it watches `~/.pi/agent/sessions` and renders a live
agent and instruction tree in the terminal. This is the proof of concept for
`../RUST-FEASIBILITY.md` — read that first for the why; this file is the how.

```
 agentarena native poc                       33 agents · 4 live · 9.3M tok · $3.17 · 3460 tools · 140 err
┌ agents ────────────────────────┐┌ tree · agentarena-improver · 284 entries ──────────────────────────┐┌ step ────────────────┐
│● agentarena-impr…thinking    58││   · model → x-test-2                                               ││other model_change    │
│  66a0cb 1069 entries · 1d      ││     └ bash result · # Evaluation cases, results, and policy  17ms  ││                      │
│○ big-environment…turn done   1.││   ⚙ → bash cd /home/haojunsecondbrain/orca/workspaces/agent… 1m05s ││                      │
│  8b4e10 1208 entries · 1d      ││     └ bash result · 1 packages/server/src/index.ts           52ms  ││                      │
│ dispatched 5 live · 7 known    ││   ⚙ → bash cd /home/haojunsecondbrain/orca/workspaces/agent…  6.9s ││                      │
│● x-test-2     ready   agentaren││     └ bash result · import { createServer, type IncomingMes…  13ms ││                      │
│● x-test-1     ready   fbb45e71-││   ⚙ → bash cd /home/haojunsecondbrain/orca/workspaces/agent… 21.4s ││                      │
└────────────────────────────────┘└────────────────────────────────────────────────────────────────────┘└──────────────────────┘
 ↑↓ move · tab pane · ⏎ fold · f follow · r rescan · q quit    [41 scans · 2032 fs events · orca 7 dispatched]
```

## Run it

```bash
cargo build --release
./target/release/agentarena-poc             # live TUI over ~/.pi/agent/sessions
./target/release/agentarena-poc --check     # one-shot stats, no TUI (scriptable)
./target/release/agentarena-poc --root DIR  # watch a different session store
AGENTARENA_NO_ORCA=1 ./target/release/agentarena-poc   # pi sessions only, no roster poll
cargo test                                  # 6 integration + 2 unit tests
```

Keys: `↑`/`↓` select, `tab` cycle pane, `enter` fold/unfold a turn, `f` follow
the newest live agent, `r` full rescan, `q` quit.

## Why it is shaped this way

**Two sources, because neither is enough.** pi session files say what an agent
*did*, but a dispatched worker writes no session line until its first turn, and
an exited one stays on disk forever. `orca orchestration worker-list --json` says
which agents *exist* and whether they are `live` or `exited`, but nothing about
what they are doing. So `src/session.rs` tails the files and `src/orca.rs` polls
the roster on its own thread, and the agents pane pins the roster at the bottom
where 33 sessions cannot scroll it away. The header counting *4 live* pi sessions
while the roster shows *5 live* workers is the whole thesis in one frame.

**Incremental tail-reading, not re-parsing.** `Session::refresh()` keeps an
`offset` and a `pending` buffer and reads only from `offset + pending.len()`. The
three awkward cases are the actual work, and `tests/incremental.rs` covers each:

- a partial line at EOF (a live agent caught mid-write) is buffered, and is *not*
  counted as a bad line;
- a file that shrank (rotation) resets and recomputes totals instead of
  accumulating forever;
- a malformed line increments `bad_lines` and the stream continues.

Both bugs the tests caught were in that logic — one seeked to `offset` instead of
`offset + pending.len()` and duplicated a line once it completed; one derived
`short_id()` from the wrong end of the UUID.

**The turn projection exists because the data is a ladder.** All 33 sessions in
the real store are pure chains: max fanout 1, zero branching nodes, deepest chain
1,206. Rendering `parentId` 1:1 gives 1,206 levels of indentation. What is
actually parallel is tool calls inside one assistant message (386 of 3,240 have
2–4). So `ui::project` re-projects into `(turn, step)` rows, with `↳` marking
where the parent departs from the previous entry, and the first visible row of a
turn is `turn N · M steps — <prompt preview>`.

**`durationMs` is read, not derived.** Assistant messages carry an authoritative
`message.durationMs` (6645 ms where the timestamp gap is 6653; tool results have
gaps of 0–2 ms against durations of 2119, 73, 40). The TypeScript adapter derives
durations from two clock readings and clamps them non-negative; this one just
reads the field.

## Layout

| file | lines | what |
| --- | ---: | --- |
| `src/session.rs` | 639 | JSONL model, incremental parser, `Store` (scan/merge/prune) |
| `src/orca.rs` | 203 | roster poller thread; `parse_workers` is testable without Orca |
| `src/ui.rs` | 728 | agents \| turn tree \| step detail; projection and folding |
| `src/main.rs` | 287 | `notify` + 250 ms tick + key input; `--root`, `--check` |
| `src/lib.rs` | 10 | module root, so the parser and projection are testable headlessly |
| `tests/incremental.rs` | 234 | 6 integration tests against a temp session store |

## Known limits (deliberate, for a PoC)

- The step detail pane shows a summary line, not the full text of a block.
- No search, no filtering, no export.
- The tree is per-session. Joining sessions into one cross-agent instruction tree
  needs lineage that Orca is not currently recording — see §2.3 of the report.
- `--check` parses the whole store on every run (that *is* the measurement).

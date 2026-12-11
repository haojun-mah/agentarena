#9  feat(rust): agentarena-core + --serve — the port, proven against the unchanged React viewer
head: agentarena/rust-core -> agentarena/rust-poc

# Executing the accepted Rust verdict: `agentarena-core`, `--serve`, and the data-model fix

Implements §6 steps 1–3 of `RUST-FEASIBILITY.md` (PR #2, branch `agentarena/rust-poc`). Step 4 is
not a code change in this repo; step 5 (composer in React) is explicitly out of scope and untouched.

Base: `agentarena/rust-poc` (`5397c50`), so `rust-poc/` and the report come along unchanged and the
diff below is purely the new work.

## What is here

**`agentarena-core/` — the crate (§6.1, ~1,500 lines)**

| module | ported from | what it is |
| --- | --- | --- |
| `session.rs` (677) | `rust-poc/src/session.rs` (639) | incremental JSONL parser + `Store`; unchanged in behaviour, plus `Session::empty` |
| `adapt.rs` (1,236) | `packages/pi-trace/src/adapt.ts` (735) | pi session → `Trace`; span ids, timing, content blocks, usage, nested calls, issues |
| `model.rs` (463) | `packages/schema/src/types.ts` | the wire types, camelCase, `Option` ≠ `null` exactly like TS `?` |
| `tree.rs` (474) | `packages/schema/src/tree.ts` (364) | `buildForest`, `flattenForest`, `buildTimelineRows`, `buildGraph`, `validateSpans`, `unionDuration`, `computeTotals`, `refreshTrace`, `ancestorsOf`, `subtreeOf`, `isOpen` |
| `resolve.rs` (262) | new — the §6.3 fix | turn/step projection, `message.durationMs` |
| `discover.rs` (163) | `packages/server/src/*` | session discovery, cwd guessing |
| `orca.rs` (203) | `rust-poc/src/orca.rs` | roster via the Orca CLI (never `orchestration.db`) |
| `ids.rs` (63) | `packages/schema/src/ids.ts` | the stable id function; span ids must match or the two servers disagree |

**`agentarena/` — the binary (§6.2, ~1,700 lines)**

- `ui.rs` (675) — the ratatui TUI from the PoC, now driven by `agentarena_core::resolve::project`
  instead of its own copy of the projection.
- `serve.rs` (783) — `/api/health`, `/api/sessions`, `/api/sessions/newest`, `POST /api/sessions/load`,
  `GET|POST /api/runs`, `GET|DELETE /api/runs/:id`, `POST /api/runs/live/start`,
  `POST /api/runs/:id/spans`, `POST /api/runs/live/finish`, `GET /api/runs/live`, `GET /api/events`
  (SSE), plus static serving of `apps/viewer/dist` with SPA fallback.
- `main.rs` (480) — `--root`, `--check`, `--serve`, `--port`, `--host`, `--data-dir`, `--viewer`.

`tiny_http`, not `axum`: one dependency, no async runtime, and the whole thing still builds with a
plain `cargo build`. Total dependency count is 7 for the binary (the PoC used 6; `tiny_http` is the
addition), 3 for core.

## Proof: the unchanged React viewer runs against it

Built `apps/viewer` with the existing Vite config, served it from `agentarena --serve --viewer ../apps/viewer/dist`,
and drove it with headless Chromium. Every request it made, and the result:

```
GET  /api/health                200
GET  /api/events                200   (SSE, stays open)
GET  /api/sessions              200   41 sessions
GET  /api/runs                  200   1 run
GET  /api/runs/pi_01a25ab7-…    200
POST /api/sessions/load         200   on clicking a second session
```

Zero console errors. The header read `523 spans · 186 llm · 209 tools · 3 err · 11.54M tok · $0.32`;
the tree tab showed nested `CUSTOM / LLM / THINKING / TOOL` rows with per-row millisecond timings;
the graph tab laid out the dagre DAG; the detail panel showed attributes and children. Switching
sessions re-rendered a different trace (51h 39m, 241 llm, 183 tools, 11 err, $0.19) without a reload.

The SSE stream was exercised separately: `POST /api/runs/live/start` → `{runId}`,
`POST /api/runs/:id/spans` → `{accepted:2}`, `POST /api/runs/live/finish` → `{id}`, with
`data: {"type":"run_started"…}`, `data: {"type":"spans"…}`, `data: {"type":"run_finished"…}` arriving
in order and the finished run then readable from `GET /api/runs/:id` with its `traceId`s rewritten to
the run id — the same sequence the node server produces.

## The projection runs on both servers

The turns projection is built from **spans**, not session entries, and ships in the viewer rather
than behind a new endpoint. That means the node server serves it too, with no change to the node
server. Checked on all 41 sessions: the rows and totals produced from each server's `/api/sessions/load`
are identical, 41/41, and the rendered header and summary agree row for row (`span 2.49s · llm 1 ·
0 tools · err 1` and `1 turn · 1 steps · 0 tools · 589ms in steps` on both ports).

The 1,080-span session the viewer opens by default projects to 1 turn, 409 steps, 431 tools (48
parallel) — every llm and tool span emitted exactly once, at a maximum depth of 2 against a parentId
chain 498 deep.

## Byte-parity with the node server

Rendering the same screen is a weak test; the two servers could agree on screen and disagree in the
JSON. So both were run side by side over all 41 real sessions and their responses diffed.

Six divergences turned up and were fixed:

1. **Float parsing.** `serde_json`'s default parser rounded the last bit off cost values
   (`0.003764287125` where the file, and JS, hold `0.0037642871249999998`). The `float_roundtrip`
   feature fixes it.
2. **Key order.** Rust's `BTreeMap` sorted attribute keys where JS preserves insertion order. The
   `preserve_order` feature restores it — and matters for more than cosmetics, because truncation
   keeps the *first* 8,000 characters, so a different order keeps different characters.
3. **`content[].arguments`** was being truncated into a string; `adapt.ts` passes it through raw and
   only truncates where it lands in `attributes.input`.
4. **`byteLength` / `resultBytes`** counted bytes; `JSON.stringify(x).length` counts UTF-16 code
   units. Truncation lengths now count UTF-16 units too.
5. **The session name** was silently clipped at 120 chars; TS appends `…[N chars truncated]`.
6. **Integral costs** serialized as `0.0`; `JSON.stringify` writes `0`.

Result over 41 sessions / 18,109 spans: **41/41 semantically identical, 38/41 byte-identical.** The
three that are not differ only in whether `attributes` or `errorMessage` appears first on nested tool
spans — the same fields, the same values, in a different order.

## The data-model fix (§6.3)

Both problems live in the model, so both were fixed in core where every frontend inherits them.

**Durations.** `Entry::span_ms()` reads `message.durationMs` and only falls back to the two-clock
derivation when it is absent. This is not a cosmetic preference: across the 41 real sessions every
one of 2,535 assistant messages carries `durationMs`, and it differs from the parent-timestamp gap in
2 of 267 comparable cases — so the old derivation was almost right almost always, which is the worst
kind of wrong. LLM span width in the adapter still uses the request/response timestamps
(`attributes.durationMs`), because that is the only place a *span* width is recoverable from a file
that stores one number; the field is labelled as the estimate it is.

**Depth.** `resolve::project` maps entries onto `(turn, step)`: a turn is one user prompt,
a step is one assistant message plus the tools it issued, and parallel calls share a step. Depth is
`0..=2` regardless of run length. The TUI renders this (a 1,681-entry session shows as
`turn 1 · 741 steps` on one line); the React tree still indents `parentId`, which is the remaining
piece of §6.3 and the one thing this PR does not finish — see caveats.

## Tests

Rust, 62 total, all green (`cargo test` in `agentarena-core` and `agentarena`):

| suite | tests | ported from |
| --- | --- | --- |
| `agentarena-core` unit (`src/`) | 5 | — |
| `tests/adapt_contract.rs` | 21 | `packages/pi-trace/test/adapt.test.ts` (21) |
| `tests/tree_contract.rs` | 18 | `packages/schema/test/tree.test.ts` (17) |
| `tests/incremental.rs` | 6 | `rust-poc/tests/incremental.rs` |
| `agentarena` unit (`src/`) | 12 | — |
| `packages/schema/test/turns.test.ts` (TS) | 18 | new |

The TS suites still pass, with the new projection tests included: schema 44 (was 26), pi-trace 21,
arena 18, server 11.

## Caveats, honestly

- **The old tree pane still indents `parentId`.** It is kept for faithful control flow, but the
  projection now reaches both frontends: `packages/schema/src/turns.ts` + a fourth "turns" tab
  project the same spans onto `(turn, step, parallel tool calls)` with depth capped at 2. Built from
  spans rather than session entries, so it renders against the node server too — no new endpoint,
  no capability probe.
- **`cargo fmt` and `cargo clippy` were not run** — neither is installed on this host. The code is
  hand-formatted and compiles without warnings, but CI should gate on both.
- **Three sessions are not byte-identical** to the node server (nested-span field order, above).
  Nothing consumes the order; the parity harness is in the PR description rather than the repo,
  because it needs both servers running.
- **`/api/runs/live*` was verified by hand, not by the viewer** — the viewer has no live-run UI, so
  the test was curl plus `GET /api/runs/:id` after finishing.
- **`--serve` binds `127.0.0.1` with no auth**, same as the node server. Fine on a laptop; not a
  thing to expose.
- **The composer is untouched and stays React**, per the report.
- **`pnpm typecheck` needs `packages/*` built first** (`pnpm -r build`). On a clean worktree it
  reports three TS2307s in `packages/arena/src/cli.ts` because that package imports its own `dist`;
  after a build all five packages and the viewer typecheck clean (0 errors). Pre-existing, not
  introduced here.


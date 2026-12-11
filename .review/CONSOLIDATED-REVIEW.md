# Consolidated review — agentarena open PRs

Four PRs reviewed against five installed skills (`code-review` two-axis, `hallmark`,
`design-taste-frontend`, `frontend-design`, `ui-ux-pro-max`) plus direct measurement.
Findings are deduped across reviewers; every MUST-FIX below has a red/green proof
(the test fails on the pre-fix source, passes after).

**Merge order: #3 → #5 → #2 → #9.** Nothing is merged by this review — readiness only.

| PR | Branch | Head reviewed | Verdict |
|---|---|---|---|
| #3 | `agentarena/self-improve` | `ae9b089` | **ready** |
| #5 | `agentarena/self-improve-2` | `a513336` | **ready** |
| #2 | `agentarena/rust-poc` | `b69e83f` | **ready** |
| #9 | `agentarena/rust-core` | `cf65684` | **ready** |

---

## Triage

### MUST-FIX (merge blocker) — all three closed and re-gated

| # | Finding | file:line | Status |
|---|---|---|---|
| O1 | CI is red on every PR *and on main*: `packages/arena/src/cli.ts` imports its own package, and `tsconfig.typecheck.json` maps only `@agentarena/schema`, so `pnpm typecheck` (which CI runs **before** `build`) cannot resolve `@agentarena/arena`. | `packages/arena/src/cli.ts:6,7,158`, `packages/arena/tsconfig.typecheck.json:5-7` | **fixed** — one-line self-map, ported to every branch |
| O3 | `POST /api/runs` answered `400 invalid_trace` — with the message `"trace.spans must be an array of spans"` — for a body whose `spans` *was* an array. Rust deserialised a strict `Trace`; `Span` requires `traceId` and `status`, which the node server never checks at runtime. The repo's own `packages/server/test/server.test.ts` POSTs exactly that shape. | `agentarena/src/serve.rs:570` (`lenient_trace`), `agentarena-core/src/model.rs` (`pub struct Span`) | **fixed** — fills the five context-determined fields, then deserialises |
| A3-M1 | Every Arena-native trace rendered a *blank canvas* behind a `0 turns · 2 steps` strip. `groupByTurn` dropped rows preceding the first `turn` row and a `turn` row required `isUserMessage`; the Arena runner never sets `role`. Empty-state text unreachable because `rows.length !== 0`. | `packages/schema/src/turns.ts:222` (`if (!current) continue;`), `:253`, `USER_ROLES` at `:53`; `packages/arena/src/runner.ts:160,323-325` | **fixed** — synthetic turn 0, plus Arena input message opens a turn |

### SHOULD-FIX — 3 fixed, 3 found and left

| # | Finding | file:line | Status |
|---|---|---|---|
| A3-M2 | `maxChainDepth` walks `parentId` to the root for every span with a fresh `Set` — O(n·depth). Measured: 600 spans → 113 ms, 2,000 → 886 ms, 8,000 → 24,096 ms; real sessions reach depth **1,206** (`RUST-FEASIBILITY.md:360`), so ~200 ms of main-thread block per trace open, paid for a note usually hidden. | `packages/schema/src/turns.ts:234-249`; `TurnsView.tsx:35,68` | **fixed** — one-pass memoised depth, regression test pins 2,000-deep |
| A3-S1 | The newest turn is expanded by default and renders every child row unwindowed — one prompt + 20k spans is a single group of 19,997 children, all in the DOM. | `TurnsView.tsx:39-44` (seed), `:98-130` (map) | **fixed** — `MAX_ROWS_PER_TURN = 500` with an explicit "showing 500 of N" note (`:133,162-166`) |
| A3-S2 | `.turns-summary` was 10 px at **3.28:1** (`--text-faint #5c6875` on `--bg-panel #0f1318`), under AA 4.5:1 — on a line the user must read. | `apps/viewer/src/styles.css:1004-1019` | **fixed** — now `--text-dim` (6.34:1), comment records both ratios |
| O5 | Rust `list_runs` silently `continue`d past an unparseable `.json`, so a torn write made a run vanish from the sidebar with no explanation. Node answers `{runs, unreadable:[{file,message}]}`. | `agentarena/src/serve.rs:750` | **fixed** — returns both lists; key absent when clean |
| O4 | `/api/sessions` shape drift: `mtimeMs` float→int, `root` `null`→absolute path; `/api/health` adds `clients` and a `version`; extra `/api/runs/live` route absent from node. | `agentarena/src/serve.rs` (~`:194-206`, `:299`) | **left** — additive or cosmetic; no client reads the changed fields |
| O6 | No `panic::set_hook` in the TUI, so a panic inside `event_loop` leaves the terminal in raw mode + alternate screen with the cursor hidden. | `agentarena/src/main.rs:268-278`; `rust-poc/src/main.rs:180-189` | **left** — recovery is `reset`, and the panel is a feasibility PoC |

### NICE-TO-HAVE (found, not merge-relevant)

- `▶`/`▼` used as an icon and the toggle is a bare `onClick` div — `TurnsView.tsx:89`.
- Five metrics packed into one `·`-joined text node — `TurnsView.tsx:64-67` (matches `DetailPanel.tsx:120`).
- Running spans render `0ms` unflagged — `end: null` / `status: "running"`.
- Rust: 3 clippy warnings and a 79/19-diff `cargo fmt` gap in the new crates; unused `unicode-width` (both crates) and `serde` derive (bin); `chrono::Utc::now()` re-implemented next to `now_millis()`; `by_id` built 3× in `tree.rs`; `SpanKind::parse`/`LinkKind::parse` with zero call sites; `spans.clone()` at `serve.rs:355` only to feed an SSE frame; doc table omits the real `GET /api/runs/live` route.
- Duplication: `orca.rs` byte-identical in both crates (203 lines) with no dependency between them; `base36` copied with different guards; `turns.ts` projection exists in both TS and Rust. A workspace root would pin them.

---

## What was fixed, per PR

All four branches carry their own review-fix commit (so each merges independently);
#2/#5/#9 also carry O1's one-liner because CI runs it before `build`.

- **#2** `b69e83f` — `span_ms()` unguarded subtraction panicked on `0 - i64::MIN` (reachable from one unparsable `timestamp`); `refresh()` keyed on `(len, mtime)` only, so a rotation to a *larger* file resumed at a stale offset and a same-length rewrite kept stale entries — now tracks `(dev, ino)` and re-reads the last complete line to tell a regrown file from an append; `from_utf8_lossy` ran *before* parsing, so a non-UTF8 byte became U+FFFD and the line parsed "successfully" with `bad_lines` never moving.
- **#5** `3c2e7d8` + `a513336` — adapter tool durations (below), failed-delete answered `404` while `GET` still served the file, and CI's self-map.
- **#9** `ca5fd50`, `30322ec`, `58f8e0f`, `d551654`, `cf65684` — turns-view correctness (A3-M1/M2/S1/S2), contract parity, unbounded SSE queue → bounded `sync_channel(256)` with `try_send`, dead `impl Read for EventStream` removed, state-mutating `GET /api/runs/live/start` dropped, the two divergent sessions-root helpers unified (`--serve` ignored `PI_SESSIONS_ROOT`), the O3 span shape, and O5.
- **#3** `ae9b089` — CI self-map; otherwise the round-1 diff stands as audited by PR #4/#6.

### The one finding shared by three PRs

`packages/pi-trace/src/adapt.ts` placed every tool span at its *owning assistant
message's request instant* and recorded `durationMs = end - start`. Because the
assistant timestamp is the request time, a tool span absorbed the model's whole
generation: on a real 1,090-tool session **1,019 of 1,019** tool spans overlapped
their `llm` parent and the median tool read **5,695 ms for a 51 ms tool**. The
`toolResult.durationMs` that PR #2's own report calls authoritative was dropped.

Fixed in both adapters by working back from the result
(`startAt = entryTimestamp - declaredMs`, falling back to the old rule for files
recorded before the field existed), with the declared value kept in
`attributes.durationMs`. After the fix, on the same session: **0 overlaps**,
median width **53 ms**, and `end - start === durationMs` on all **2,215** spans
that declare one. Byte-identical output across Rust and TS on **10,631 spans**
from six real sessions.

---

## Gates re-run

| Gate | #3 | #5 | #2 | #9 |
|---|---|---|---|---|
| `pnpm -r run test` | 129 (32+20+36+41) | 192 (57+34+36+22+43) | — | 102 (49+18+24+11) |
| `cargo test` | — | — | 12 | 73 (51 core + 22 bin) |
| `pnpm -r run typecheck` | 5 Done | 5 Done | — | 5 Done |
| `pnpm -r run build` | exit 0 | exit 0 | — | exit 0 |
| `cargo clippy --all-targets` | — | — | 1 (pre-existing) | 0 new |
| Cross-server contract | — | — | — | identical on 6 probes |
| Rust↔TS adapter parity | — | — | — | 10,631/10,631 spans |

Notes on the numbers:
- #5's body claims **187**; at its pre-review head `e4e1f30` the suite measures
  **183** (viewer 18, not 22). The 187 is only reached *after* the review-fix
  commits. Not a defect — the body was written against a moving tree — but the
  figure should not be quoted as the PR head's.
- Rust `cargo fmt --check` reports 11 diffs on #9, all in `main.rs`/`ui.rs`
  pre-existing at the branch base; `serve.rs` (every line this review touched) is clean.
- **#9's viewer has no test runner** (`apps/viewer/package.json` has no `test`
  script); the turns-view regressions are pinned in `packages/schema/test/turns.test.ts`
  instead, which is where the projection lives.

### Gates beyond the suite

- **O1 proven both ways.** With the self-map: 5 projects Done. Without it and with
  `dist/` moved aside: `src/cli.ts(6,39): error TS2307: Cannot find module '@agentarena/arena'` ×3, `Failed`.
- **O3 proven both ways, live.** Bare span → Rust `400 invalid_trace`, node `201`; after
  the fix both `201`, and Rust stores the normalized span (`traceId:"z3"`, `status:"ok"`)
  instead of nulls. `spans` missing → both `400 invalid_trace`.
- **A3-M1/M2 proven both ways.** The three regression tests fail on `ca5fd50~1`
  (`3 failed | 46 passed`) and pass on the fix (49 passed).
- **Tool-duration fix proven both ways** in both languages: with the old start rule
  the new tests fail (TS `2 failed`, Rust `left: 5040, right: 40`) and pass with it.

---

## Ready to merge

- **#3 — yes.** Stacked base; merges first. CI fix included; 129 tests green.
- **#5 — yes**, after #3 (it is stacked on `5b78548`, not on `main`). 192 tests green.
- **#2 — yes.** Self-contained `rust-poc/`; 12 Rust tests green; the two invariants
  PR #2's report relies on (rotation, `durationMs`) now have tests that fail without their fix.
- **#9 — yes**, last, after #2 (it ports the PoC into `agentarena-core`). 73 Rust +
  102 TS tests green, contract and adapter parity verified against the node server.

**Ready to merge: all four.** No merge performed — awaiting authorization.

Remaining, deliberately not fixed: O4 (shape drift, additive), O6 (TUI panic hook),
the NICE list, and the `orca.rs`/`turns.ts` duplication, which wants a workspace root
and is a refactor rather than a review fix.

---

## Merge log (authorized after review)

Order as reviewed — #3 → #5 → #2 → #9 — regular merges, each gated on green CI
before the next. All five SHAs are on main at `735e7e0`.

| # | Merge commit | What landed |
|---|---|---|
| 1 | `4e90d19` | PR #3 — round 1, ten iterations. **First green CI on this repo since the arena package landed** (O1). |
| 2 | `e164ae5` | PR #5 — round 2, eight iterations. Merged into its stacked base `agentarena/self-improve`. |
| 3 | `4bdc00c` | PR #10 (opened during the merge) — lands the combined #3+#5 lineage on main. |
| 4 | `16d2c89` | PR #2 — the Rust PoC, with the incremental-reader fixes. |
| 5 | `735e7e0` | PR #9 — the core + `--serve`, retargeted to main after its base merged. |

Three conflicts needed resolving, none of them semantic:

- **#5 vs main** — #3 and #5 independently carried the *same* adapter fix, so the
  hunks collided. The `adapt.ts` change is byte-identical on both sides; only two
  comment blocks in `server.ts` differed. `server.test.ts` needed both suites kept
  (#5's delete-failure suite and main's derived-totals test) → 43 → 44 tests.
- **#9 vs main** — `rust-poc/src/session.rs` and `tests/incremental.rs` were
  add/add because both branches created them independently; main's copies carry
  the reviewed fixes, so those win. `packages/schema/src/index.ts` needed both
  sides' exports (turns + the four loop-bound symbols).

### A defect that only CI could find

#5's suite was green locally and **failed in CI**: `apps/viewer` was the one
tested package without a `resolve.alias` for `@agentarena/schema`, so its
timeline suite depended on a `dist/` from an earlier build. CI runs
`typecheck → test → build`, so no `dist/` exists at test time. Fixed with
`apps/viewer/vitest.config.ts` following the convention every other package
already documents ("so a clean clone can `pnpm test` without `pnpm build`
first"). #3 passed only because it has no viewer tests.

### Final state of main (`735e7e0`, verified on a fresh clone)

| Gate | Result |
|---|---|
| `pnpm typecheck` | 5/5 Done |
| `pnpm test` | **216** (80+34+36+22+44) |
| `pnpm build` | exit 0 |
| `cargo test` | **85** (51 core + 22 bin + 12 poc) |
| CI on main | green on every merge |

Left unfixed as agreed: O4 (additive shape drift), O6 (TUI panic hook), the NICE
list, and the `orca.rs` duplication, which wants a workspace root.

## Round 3 and the audit record (second pass)

Logged after the first four merges. `main` is at `286caa9`; **no open PRs remain**.

| # | Merge commit | Note |
|---|---|---|
| 6 | `7c6546b` | PR #7 — round 3 (brain v20). Rebased onto `main`, which surfaced a *semantic* conflict, not a textual one. |
| 7 | `1611310` | PR #4 — round-1 audit |
| 8 | `fcf123f` | PR #6 — round-2 audit |
| 9 | `286caa9` | PR #8 — round-3 audit |

### Round 2 and round 3 disagreed about where a trace is repaired

Round 2 materialised derived totals **at write time** (`withTotals` wrapping
`saveTrace`, `loadRun` and `listRuns`). Round 3's premise is the opposite: the file
is the producer's record and repair happens **on the way out**. Both cannot hold —
once round 2 had filled totals on save, `GET /api/runs/:id` could never report a
repair, because there was nothing left to repair. Two of round 3's own tests caught
exactly that after the rebase ("names what it had to repair instead of silently
cleaning the trace", "still stores what it was given, comments and all").

Resolved in favour of round 3's boundary, and `withTotals` was **removed** rather
than kept beside it: `readableTrace` rebuilds every summary field from the spans
(including totals) in `listRuns` and on GET, so the sidebar still never sees
`undefined`, and it additionally repairs `source`, `name`/`id` and the time window
that round 2 left alone. Two mechanisms for one rule is how they drift. Recorded as
its own commit (`c57b1aa`) so the decision is reviewable rather than buried in a
rebase.

The rebase also needed the usual textual work: `packages/schema/src/index.ts`
needed both sides' exports (turns, `TraceRepair`, the four loop-bound symbols).

### The audits were not edited

Each of #4/#6/#8 adds exactly one new file and touches nothing else. All three were
rebased onto the merged `main` so CI would test the real tree, and the audit text is
**byte-identical before and after** — verified by blob SHA, not by eye:

| PR | File | Blob before | Blob after |
|---|---|---|---|
| #4 | `AUDIT-REPORT.md` | `6b59e02` | `6b59e02` |
| #6 | `AUDIT-REPORT-R2.md` | `68f12e2` | `68f12e2` |
| #8 | `AUDIT-REPORT-R3.md` | `4cba059` | `4cba059` |

### Final state of main (`286caa9`, fresh clone)

| Gate | Result |
|---|---|
| `pnpm typecheck` | 5/5 Done |
| `pnpm test` | **239** (91+36+34+27+51) |
| `pnpm build` | exit 0 |
| `cargo test` | **85** (51 core + 22 bin + 12 poc) |
| CI on main | green on every merge |

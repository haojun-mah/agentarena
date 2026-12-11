# B2 — PR #9 vs RUST-FEASIBILITY.md §6 (SPEC axis)

Scope: does PR #9 deliver the five numbered work items in RUST-FEASIBILITY.md §6 (lines 392–411)?
Worktree: `review-pr9`, branch `review-fixes/pr9`, HEAD `3622ae0` (plus **uncommitted** work, see
Caveat A). Verification: `cargo build --release`, `cargo test`, both servers live on :7891/:7892,
and every `apps/viewer/src/lib/api.ts` route differentially probed.

**Caveat A — the measured tree is not the PR's tree.** At 11:27 (during this review) another process
rewrote 20 files in the worktree (1202+/240−, dropping to 1196+/234− with `-w`); `agentarena/src/serve.rs`
went 929→1175 lines and 6→12 inline tests, and formatting churn is mixed in (`agentarena-core/src/tree.rs`
diff is almost entirely rustfmt). Everything below was **re-verified against `git show HEAD:<file>`**;
the report therefore grades the commits, and says so wherever the dirty state differs. The other
process also rebuilt `apps/viewer/dist` at 11:28 from a `packages/schema/src/turns.ts` that is newer
than HEAD — so viewer runs are against a dist that does not correspond to `3622ae0`.

---

## Item 1 — `agentarena-core` crate (session.rs, adapt.ts, tree.ts, tree.test.ts as contract)

**Verdict: DELIVERED.**

- Crate exists, no server/TUI dependency in it: `agentarena-core/Cargo.toml`; `agentarena-core/src/lib.rs:1-32`.
- `session.rs` ported: `agentarena-core/src/session.rs:1-706` (entry model, `Entry::span_ms()` at
  session.rs:79-85 with the `message.durationMs` preference at session.rs:373, timestamps fallback
  guarded to `< 86_400_000` ms).
- `adapt.ts` mapping ported: `agentarena-core/src/adapt.rs:1-1265` (LLM/tool/message/compaction/
  custom spans, `attributes.toolCallId`/`input`/`resultBytes`, `omittedBytes` accounting).
- `tree.ts` projections ported: `agentarena-core/src/tree.rs:1-494` — `build_forest`, `flatten_forest`,
  `build_timeline_rows`, `build_graph`, `validate_spans`, `compute_totals`, `refresh_trace`,
  `ancestors`, `subtree` (`tree::unionDuration` equivalent is `tree.rs:395-410`; note the TS
  `packages/schema/src/tree.ts:257` union helper has no test on either side).
- Contract tests present and **case-for-case identical to the TS suite** — see the tree-contract
  section below.
- Plus `resolve.rs` (turn projection), `discover.rs`, `orca.rs`, `ids.rs`, `model.rs`.
- `cargo test --manifest-path agentarena-core/Cargo.toml`: 50 pass (5 lib + 21 `adapt_contract`
  + 6 `incremental` + 18 `tree_contract`).
- Byte-level proof the port is real: the same 868 KB / 401-span pi session loads through Node
  (:7892) and Rust (:7891) with **identical totals** (`spanCount 401, llmCalls 121, toolCalls 181,
  errors 18, inputTokens 415523, outputTokens 89100, totalTokens 9018287, cost 0.18476262537499993,
  durationMs 1538797, busyMs 1538288`), identical issues (2 orphan-span warnings), and **0 field
  diffs across all 401 spans** under canonical (key-sorted) JSON. File bytes differ only in object
  key order (`attributes` before/after `errorMessage` on tool spans).

## Item 2 — `--serve` on the same binary, viewer runs unchanged

**Verdict: DELIVERED (viewer genuinely runs; five shape drifts vs the Node server remain).**

Route-by-route differential, Rust :7891 vs Node :7892 (`/tmp/b2/matrix.sh`, repeated after rebuild).
"same" means identical status code and identical body modulo ids/paths.

| Route | Rust | Node | Verdict |
|---|---|---|---|
| GET `/api/health` | 200 `{ok,version:"0.1.0",dataDir,liveRuns,clients}` | 200 `{ok,version:"0.0.0",liveRuns,dataDir}` | **drift** — extra `clients`, different `version` |
| GET `/api/sessions` | 200 `{root,sessions:[{file,...}]}` | same | same |
| GET `/api/sessions/newest` | 200 `{file}` | 200 `{file,cwd,matched}` | **drift** (baseline only, see B-4) |
| POST `/api/sessions/load` `{}` | 400 `{error:"missing_file"}` | same | same |
| POST `/api/sessions/load` unknown file | 404 `{error:"session_not_found",file}` | same | same |
| GET `/api/runs` | 200 `{runs:[]}` | same | same |
| POST `/api/runs` `{id:"zz1"}` | 400 `{error:"invalid_trace",message:"trace.id must be a non-empty string"}` | same | same |
| POST `/api/runs` `{}` | 400 `...trace.spans must be an array` | same | same |
| GET `/api/runs/:id` missing | 404 `{error:"run_not_found",id}` | same | same |
| DELETE `/api/runs/:id` missing | 404 `{error:"run_not_found",id}` | same | same |
| POST `/api/runs/:id/spans` unknown live id | 404 `{error:"live_run_not_found",id}` | same | same |
| POST `/api/runs/live/nope/spans` | 404 `{error:"unknown_endpoint",path}` | same | same |
| POST `/api/runs/live/start` | 201 `{runId}` + SSE `run_started` | same | same |
| POST `/api/runs/live/finish` unknown id | 404 `{error:"live_run_not_found",id}` | same | same |
| GET `/api/events` | SSE `:connected` → `run_started` / `spans` / `run_finished` | same names, same payloads | same |
| GET `/api/unknown`, `/api/sessions/load` (GET) | 404 `unknown_endpoint` | same | same |

SSE parity is exact on the happy path: `data: {"type":"run_started","runId":…,"name":…}`,
`data: {"type":"spans","runId":…,"spans":[…]}` (echoing the span), `data: {"type":"run_finished","runId":…}`,
keep-alive `: ping` every 15 s. Header block: Rust adds `Server: tiny-http`; Node adds
`Date`/`Transfer-Encoding`. Both send `Access-Control-Allow-Origin: *`. The viewer reacts only to
`run_started`/`run_saved`/`run_finished` (`apps/viewer/src/App.tsx:25`) and ignores `spans`, so the
extra/missing frames do not affect it.

Live-run parity (open POST → close patch POST → finish): both merge the patch, end at `end:2500`,
`status:"ok"`, attributes merged wholesale; both list the run as harness `arena`; both `DELETE`→200
`{deleted}` then 404; both `finish`→200 `{id}`. One cosmetic divergence: Rust rewrites the span
`traceId` to the run id, Node keeps the posted `"TRACE"` until the close.

**Viewer runs unchanged — verified, not read.** Built `apps/viewer/dist` served by both servers,
driven headless (Playwright, Chromium 1255):
- `/` loads on both: `GET /api/health`, `/api/events` (SSE open), `/api/sessions`, `/api/runs`; then
  `POST /api/sessions/load` on click. **Zero console errors, zero page errors, zero failed requests**
  on both servers.
- Same session file yields the identical headline (pi · 7.14s · llm 1 · tools 0 · err 0 · 19k tok ·
  $0.0032) and identical graph node text on both.
- All four tabs render on Rust: graph (10 SVG nodes), timeline (0ms…7.14s axis + rows), tree
  (indented rows), turns (`1 turn | 1 step | 0 tools | 6.76s in steps | TURN 0 | (no user prompt) |
  +1 | TURN 1 | Reply with exactly: PONG`).
- Click-to-trace latency ~4.2 s on **both** servers → not a Rust-only stall.

Residual shape differences that the viewer does not currently observe:
1. `GET /api/health` adds `clients` and reports `version:"0.1.0"` (`agentarena/src/serve.rs` health
   arm at HEAD serve.rs:194-206) vs Node `version:"0.0.0"` with no `clients`.
2. `GET /api/sessions/newest` returns `{file}` only (`serve.rs:219-224`); Node's baseline returns
   `{file,cwd,matched}` (`/tmp/review/fix-pr5/packages/server/src/server.ts:150-160`). The PR's own
   Node server (`packages/server/src/server.ts:108-113`) returns bare `{file}` — this is drift
   against the PR#5 baseline, not a PR#9 regression.
3. Rust has an extra `GET /api/runs/live` (`serve.rs:299` at HEAD, `:334` in the dirty tree) returning `{runs:[liveIds]}`; Node parses
   `live` as a run id and 404s `run_not_found`. Viewer never calls it.
4. Malformed JSON is not rejected: `read_json` returns `Value::Null` on parse failure
   (`serve.rs:629-636`), so `POST /api/runs/live/start` with body `notjson` answers **201 + runId**
   where Node answers `400 {error:"invalid_json",…}`; `live/finish notjson` answers
   `400 {error:"missing_run_id"}` (vs `invalid_json`), and `live/finish {"runId":123}` answers
   `400 missing_run_id` where Node answers `404 live_run_not_found, id: 123`.
5. Static serving diverges (see M-3).
6. `POST /api/runs/:id/spans` with a close patch lacking `kind`/`name`/`start`: HEAD Rust
   (`serve.rs:337-360`) silently drops bad spans and answers `202 {accepted:0}` **plus an SSE
   `spans` frame with `spans:[]`**, where Node answers `400 {error:"invalid_span",message:"span at
   index 0 (sp2) has no string name"}` and broadcasts nothing. The *dirty* worktree version now
   returns `202 {accepted:0,rejected:1}` — still 202, still broadcasting an empty frame.

## Item 3 — fix the data model, not the renderer

**Verdict: PARTIAL — the projection half is delivered (twice); the duration half is delivered only
inside the TUI, and the timestamp subtraction is still there in both frontends and in the span model.**

3a. *Project `(turn, step, parallel tool calls)` instead of indenting `parentId`* — delivered:
   - TS: `packages/schema/src/turns.ts` — `groupByTurn`/`buildTurnRows`/`turnTotals`/`maxChainDepth`,
     depth capped at 2, `parallel` flag when siblings > 1, turn 0 for pre-prompt work; tests in
     `packages/schema/test/turns.test.ts:1-251`; UI `apps/viewer/src/components/TurnsView.tsx`.
   - Rust: `agentarena-core/src/resolve.rs:60-200` — `Row { entry, turn, step, kind, depth, id,
     role, label, duration_ms, start, ok, parallel }`, `parallel_steps` in the totals, rendered by
     `agentarena/src/ui.rs:98` and consumed at `ui.rs:471-486`, documented at `agentarena/src/main.rs:109`.
   - The two are independent implementations — `serve.rs` exposes **no** turn projection, so the
     viewer computes its own from `@agentarena/schema` (`TurnsView.tsx:42-45`). §6 item 1 said port
     the projections; §6 item 3 said "applies to both frontends". It does, but as a second port, not
     as one shared projection.

3b. *Stop deriving durations from timestamps (use `message.durationMs`)* — **not** delivered in the
   data model, only in the TUI:
   - The real pi JSONL carries `message.durationMs` on **both** assistant and `toolResult` messages
     (201 + 267 in the 401-span sample).
   - `agentarena-core/src/adapt.rs:782` still computes `let duration_ms = (at - start).max(0);` and
     stores it as `attributes.durationMs` (adapt.rs:829); the TS twin does the same
     (`packages/pi-trace/src/adapt.ts:518`). By construction `attributes.durationMs == end - start`
     for 121/121 LLM spans, and the declared value differs (declared 6797/5169/2558/2929/777/854 vs
     stored 6813/5175/2573/2931/784/861).
   - Tool spans ignore the `toolResult` `durationMs` entirely: `agentarena-core/src/adapt.rs:349-378`
     builds `{toolCallId, input, resultBytes}` and timestamps for `start`/`end`; **0 of 181** tool
     spans carry a declared duration. Measured against the raw `toolResult`: **160 of 177** matching
     tool spans have a clock duration more than 2× the declared one; worst 6825 ms vs 23 ms (297×),
     6826 vs 14 (488×), 5219 vs 49 (107×), 5219 vs 18 (290×).
   - The viewer still subtracts: `apps/viewer/src/lib/format.ts:90-93` `spanDuration()` returns
     `Math.max(0, span.end - span.start)`, used by `TraceNode.tsx:25`, `DetailPanel.tsx:39`/`:233`,
     `TreeView.tsx:120`. The turns view does the same in `packages/schema/src/turns.ts:377-380`
     `durationOf()` — despite turns.ts:30 claiming "never a gap between timestamps".
   - `agentarena-core/src/session.rs:79-85` **does** prefer the declared value (`span_ms()`), and
     that is what `resolve.rs:109/137/170/189` and `ui.rs:471` use — so the mechanism §6 asked for
     exists in the crate, but it never reaches the span model, the JSON, `--serve`, or either
     viewer. Two different notions of "duration" now coexist.

## Item 4 — Orca populates `dispatch_contexts.creator_dispatch_id` / `depth` / `last_heartbeat_at`

**Verdict: NOT STARTED.**

`grep -rin "dispatch_contexts\|creator_dispatch_id\|last_heartbeat"` across the worktree hits only
`RUST-FEASIBILITY.md:142-143` and `RUST-FEASIBILITY.md:405` — i.e. the feasibility doc naming the
problem. `agentarena-core/src/orca.rs:1-200` shells `orca orchestration worker-list --json` into
`EnvAgent { dispatch_id, task_id, agent, state, liveness, workspace }`: read-only, no `depth`, no
heartbeat, no write path (correctly — §6 item 4 is an ask to Orca, not code in this repo). Nothing in
this PR changes Orca or states the flat-tree limitation in the viewer.

## Item 5 — composer later; keep `schema/src/arena.ts` in TS

**Verdict: DELIVERED AS SPECIFIED (nothing done, which is what "later" asked for).**

`packages/schema/src/arena.ts` unchanged (261 lines, still TS, still tested by
`packages/schema/test/arena.test.ts`). No composer component under `apps/viewer/src/components/`.
Rust serves the runs these pure functions produce (`POST /api/runs` accepts the same traces).

---

## tree.test.ts as the contract — same cases?

**Yes: 17 for 17, same order, plus one extra.**

`packages/schema/test/tree.test.ts` (219 lines, `it(` at lines 35, 44, 51, 58, 68, 77, 84, 93, 101,
109, 115, 157, 168, 175, 181, 211, 216) vs `agentarena-core/tests/tree_contract.rs` (302 lines at HEAD;
`build_forest_nests_spans_by_parent_id_and_sorts_by_start` :90 … `collects_a_subtree` :319). The Rust
case names map 1:1 to the TS titles: nests/sorts, missing parents as roots, depth-first start order,
one lane per parent, child edges + explicit links, drops links to absent spans, drops duplicate ids,
flags orphans and negative durations, detects parent cycles, empty trace, counts kinds/errors/tokens/
duration, counts overlapping work once, fills totalTokens from input+output, zero duration for a point
span, recomputes endedAt and totals, ancestors nearest-first + stops at cycles, collects a subtree.
Extra on the Rust side only: `a_deep_chain_does_not_overflow_the_stack` (tree_contract.rs:329, 5000
spans) — no TS counterpart. **Present in one, missing in the other: none.** Caveat: the Rust
assertions compare concrete struct fields (not `toMatchObject`), so a *new* field added in TS would
not fail the Rust contract.

---

## MUST-FIX

- **M-1 `durationMs` is still a timestamp gap in the shipped model.** `adapt.rs:782`/`:829` and
  `packages/pi-trace/src/adapt.ts:518` write `attributes.durationMs = end - start`, and tool spans
  drop the `toolResult` `durationMs` altogether (`adapt.rs:349-378`). §6 item 3 asked for the
  opposite and calls it "the fix, not the renderer". Consequence is measurable: 160/177 tool spans
  overstate by >2× (worst 488×). — Fix in the adapter (span model), then let the renderers keep
  reading a field that is finally honest.
- **M-2 Viewer durations still subtract (`format.ts:90-93`, used by `TraceNode.tsx:25`,
  `DetailPanel.tsx:39`/`:233`, `TreeView.tsx:120`), and the new turns view repeats it
  (`turns.ts:377-380`).** Even after M-1 the viewer must read the declared value, otherwise §6 item 3
  is unfalsifiable in the UI. Pick one name (`span.durationMs`) and make all four sites use it.
- **M-3 Static serving answers 200 with the SPA shell for any missing file.** `serve.rs:582-594`
  (`resolve_static`) falls back to `index.html` unconditionally; the Node server deliberately does
  not, and its comment (`/tmp/review/fix-pr5/packages/server/src/server.ts:625-651`) explains why
  (stale chunk → "Expected a JavaScript module script but the server responded with a MIME type of
  text/html"). Verified: `/assets/missing.js` and `/nope.css` → **200 text/html** on Rust, **404
  application/json** on Node. This is the exact failure mode the sibling server fixed; it will bite
  the first time a rebuild changes a chunk hash.
- **M-4 Malformed bodies are accepted as `{}`.** `read_json` collapses a parse error to `Value::Null`
  (`serve.rs:629-636`), so `POST /api/runs/live/start` with `notjson` returns **201 + runId**. A
  client with a JSON bug creates phantom live runs and never learns. Answer `400 invalid_json` as the
  Node server does.

## SHOULD-FIX

- **S-1 `POST /api/runs/:id/spans` swallows invalid spans and can broadcast an empty `spans`
  frame.** HEAD `serve.rs:337-360` filters with `filter_map(...ok())` → `202 {accepted:0}` and
  `events.broadcast({"type":"spans",…,"spans":[]})`; the dirty-tree version reports `rejected` but is
  still 202. Node validates the merged batch and answers `400 invalid_span` with the offending index
  and field (server.ts:255-268). The viewer treats any `spans` frame as "refresh", so an empty frame
  is a wasted full reload.
- **S-2 `GET /api/health` shape drift** (`serve.rs:194-206`): extra `clients`, `version:"0.1.0"` vs
  `"0.0.0"`. Anything that renders or reports health will differ between the two servers. Either
  match the baseline exactly or document the addition.
- **S-3 Turn projection exists twice** (`packages/schema/src/turns.ts` and
  `agentarena-core/src/resolve.rs`), with `--serve` exposing neither. §6 item 3 said the projection
  "applies to both frontends"; the cheapest honest form is one route (`GET /api/runs/:id/turns`) or
  one implementation reused by both, otherwise the two will drift the first time either is touched.
- **S-4 `GET /api/sessions/newest` lacks `cwd` and `matched`** (`serve.rs:219-224`). Harmless today
  (viewer ignores both) but it is a silent contract break for any other client of the baseline.
- **S-5 No test pins the cross-language span JSON.** `adapt_contract.rs` asserts the mapping, and the
  401-span diff was equal under canonical JSON, but key *order* differs and nothing fails if it
  drifts further. A golden-file test over one real session (both sides, same fixture) would make
  item 1's "contract" claim enforceable rather than observed once.

## NICE-TO-HAVE

- **N-1 Extra `GET /api/runs/live` route** (`serve.rs:299` at HEAD, `:334` dirty) that the Node server does not have and the
  viewer does not call — either wire it into the viewer (a live-runs panel would use it) or drop it.
- **N-2 `a_deep_chain_does_not_overflow_the_stack`** (tree_contract.rs:329) is a good addition; port
  it back to `packages/schema/test/tree.test.ts` so the TS forest also has a depth bound.
- **N-3 `unionDuration`** (`packages/schema/src/tree.ts:257`) and `isOpen` (`tree.ts:362`) are
  untested on both sides — the only tree helpers with no contract case.
- **N-4 Item 4 could at least be surfaced**: the viewer knows the instruction tree is flat
  (`orca.rs` returns no depth) and §6 says "the viewer must say so". A one-line caption when every
  worker has `depth = 0` would close that half of item 4 without waiting on Orca.

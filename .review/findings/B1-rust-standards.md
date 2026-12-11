# B1 — Rust standards axis (PR #9, `review-fixes/pr9`, HEAD 3622ae0)

Judged against `rust-poc/` idiom on the base branch, per CONVENTIONS below.
Line numbers are committed HEAD. Measurement method in EVIDENCE (`/tmp/b1head` pin — the
worktree was being `cargo fmt`-ed concurrently, so HEAD numbers ≠ working-tree numbers).

## MUST-FIX

1. **Silently dropped span fragments, and `accepted` lies about it.** `filter_map(|item| serde_json::from_value(item).ok())` swallows parse failure and reports success.
   `agentarena/src/serve.rs:339-358` (the `.ok()` is :342; `let accepted = spans.len()` :350).
   The `packages/arena` client sends *fragments* on close (`{id, end, status, attributes}` — `packages/arena/src/cli.ts:120-124`), which never parse as a whole `Span`, so every close is discarded and `accepted` under-reports. rust-poc's posture is the opposite and explicit: a failed parse is *counted*, not erased (`pub bad_lines: u32` `rust-poc/src/session.rs:100`, incremented at `:264`) — the port keeps that and enriches it to `pub struct BadLine` `agentarena-core/src/adapt.rs:49`, pushed at `:79` and `:84`, with test `keeps_corrupt_lines_aside_instead_of_throwing` `agentarena-core/tests/adapt_contract.rs:145`.
   Fix: collect failures and return `(422, {"error":"invalid_span","dropped":n})` or `serde_json::from_value` into a `SpanPatch` merged into the live span; never `.ok()` away request data.

2. **`Events` doc states a drop policy the code cannot honour.** "a slow reader drops frames rather than blocking the writer" vs `std::sync::mpsc::channel()` — unbounded, `send` never drops.
   `agentarena/src/serve.rs:84-87` (doc) / `:95` (`let (tx, rx) = channel();`) / `:101` (`clients.retain(|tx| tx.send(event.clone()).is_ok())`).
   A stalled SSE tab grows memory without bound; the comment is a false guarantee in review-critical code.
   Fix: `channel()` → `sync_channel(N)` (N≈256) and say `try_send`/drop-newest in the doc, or delete the sentence.

3. **Dead `Read` impl, advertised by the module doc as the design.** Module doc says "the SSE stream is a blocking `Read` fed by a channel", but `impl Read for EventStream` is never used — `stream_events` calls the inherent `next_chunk()` and writes bytes by hand.
   `agentarena/src/serve.rs:27-28` (doc: "the SSE stream is a blocking `Read` fed by a channel") / `:399-409` (`impl Read`) / `:391` (`fn next_chunk`) / `:434-441` (consumer).
   Fix: delete `impl Read for EventStream` and the doc sentence, or delete `next_chunk` and drive the stream through the `Read` impl.

4. **State-mutating `GET` that exists in neither the route table nor the node reference.** `GET /api/runs/live/start` creates a live run.
   `agentarena/src/serve.rs:263` (`("GET", "/api/runs/live/start") | ("POST", …)`); node is POST-only (`packages/server/src/server.ts:172`); the doc table `:12-23` lists it as POST.
   Fix: drop the `("GET", …)` arm.

5. **Two `default_root` helpers with different fallbacks; `--serve` silently ignores `PI_SESSIONS_ROOT`.** Duplicate logic, divergent behaviour in one binary.
   `agentarena-core/src/session.rs:669-677` (honours `PI_SESSIONS_ROOT`, falls back `"."`) vs `agentarena-core/src/discover.rs:33-36` (ignores it, falls back `"/"`); consumers disagree — TUI `agentarena/src/main.rs:54` uses `session::default_root`, server `agentarena/src/serve.rs:72` uses `discover::default_sessions_root`.
   Fix: delete `discover::default_sessions_root`, use `session::default_root` at `serve.rs:72`.

6. **`read_json` collapses "malformed body" and "truncated at 32 MB" into `Value::Null`.** Callers then emit `missing_run_id` / `400 invalid_trace`, so a caller cannot tell an oversized body from a typo.
   `agentarena/src/serve.rs:629-636` (`if limited.read_to_end(&mut buf).is_err() { return Value::Null }`), `MAX_BODY_BYTES` at `:50`.
   Fix: return `Result<Value, (u16, Value)>` and answer `413` on `read_to_end` error / limit hit.

## SHOULD-FIX

7. **No `cargo fmt` on the branch: 79 + 19 diffs in the two new crates.** `agentarena-core` 79, `agentarena` 19, `rust-poc` 37 (baseline — pre-existing, not this PR's doing).
   `agentarena-core/src/adapt.rs` 14, `tests/incremental.rs` 13, `tests/tree_contract.rs` 12, `tests/adapt_contract.rs` 11, `src/tree.rs` 8, `src/session.rs` 8, `src/model.rs` 5, `src/discover.rs` 4, `src/resolve.rs` 2, `src/orca.rs` 1, `src/ids.rs` 1; `agentarena/src/ui.rs` 9, `src/serve.rs` 8, `src/main.rs` 2.
   Fix: `cargo fmt` in both crates (the working tree already has this uncommitted) and add `cargo fmt --check` to `.github/workflows/ci.yml`.

8. **Clippy 9 warnings in new code vs 2 in rust-poc** (4.5× on 3× the lines). All are one-line fixes.
   - `clippy::unused_imports` `agentarena/src/main.rs:390` — `Totals` unused → drop from the `use`.
   - `clippy::field_reassign_with_default` `agentarena/src/main.rs:90` → `serve::ServeOptions { sessions_root: root, ..Default::default() }`.
   - `clippy::ptr_arg` `agentarena/src/main.rs:110` → `fn check(root: &Path)` (inherited verbatim from `rust-poc/src/main.rs:59`, same warning — fix both).
   - `clippy::unnecessary_to_owned` `agentarena/src/serve.rs:168` → `route(method.as_str(), …)`.
   - `clippy::while_let_loop` `agentarena/src/serve.rs:434` → `while let Some(bytes) = stream.next_chunk()`.
   - `clippy::useless_format` `agentarena/src/ui.rs:479` → `row.label.clone()`.
   - `clippy::field_reassign_with_default` `agentarena-core/src/adapt.rs:971` → `SpanUsage { input: …, output: …, ..Default::default() }`.
   - `clippy::unnecessary_sort_by` `agentarena-core/src/discover.rs:100` → `sort_by_key(|s| Reverse(s.mtime_ms))`.
   - `clippy::unnecessary_sort_by` `agentarena-core/src/session.rs:621` → `sort_by_key(|s| Reverse(s.mtime))`.
   Then gate: `cargo clippy --all-targets -- -D warnings` in CI.

9. **Dead stores kept alive with `let _ =`.** Two locals computed, assigned, then explicitly discarded to silence `unused_variables`, with a comment rationalising it.
   `agentarena-core/src/resolve.rs:90` (`last_step_start`) assigned `:122`, discarded `:200`; `agentarena-core/src/adapt.rs:141` (`last_leaf_id`) assigned `:675`, discarded `:679`.
   rust-poc uses `let _ =` only for genuinely side-effect-only calls (`rust-poc/src/main.rs:172` `let _ = tx.send(())`; `rust-poc/src/ui.rs:209,588`), never to park a computed value.
   Fix: delete both locals and both `let _ =` lines with their comments.

10. **HTTP layer has zero tests, though `tiny_http` ships a fixture harness for exactly this.** `route(` / `handle(` / `stream_events` / `resolve_static` / `send_json` are never called from a test; the six serve tests cover only leaf helpers.
    `agentarena/src/serve.rs:681-760` (tests) vs `:149` (`handle`), `:184` (`route`), `:310` (`route_with_id`).
    `tiny_http::TestRequest` is public (`tiny_http-0.12.0/src/lib.rs:117`, builder in `src/test.rs`, `impl From<TestRequest> for Request` at `src/test.rs:53`).
    Fix: add `route_is_404_for_unknown_path`, `health_reports_live_runs`, `save_then_get_roundtrip` via `TestRequest::new().with_method(Method::Get).with_path("/api/health")` — no socket, ~10 lines each.

11. **The serialization contract the branch's own commit claims (`e471918` "byte-parity with the node server's JSON") is untested.** `model.rs` camelCase wire names, `preserve_order`, `float_roundtrip` have no test; the 45 integration tests exercise Rust→Rust only.
    `agentarena-core/src/model.rs:453-463` (`TraceSummary`, `#[serde(rename_all = "camelCase")]` at `:455`); `agentarena-core/Cargo.toml:11` (`preserve_order`, `float_roundtrip`).
    Fix: one test asserting a literal JSON string for `Trace`/`TraceSummary`/`SpanUsage` round-trip, mirroring `packages/schema/test/`.

12. **Unbounded connection handling with no timeout and no cap.** `thread::spawn` per request on top of `tiny_http`'s own pool (`MIN_THREADS = 4`, grows freely), and `tiny_http` 0.12 exposes no socket timeout at all — every open SSE tab is a permanently parked OS thread.
    `agentarena/src/serve.rs:139-146` (spawn per request); no `recv_timeout` use; keep-alive thread `:126-132` never stopped or joined.
    Fix: bound the live-client count (`if events.count() > 64 { return 503 }`) and note the thread-per-connection cost in the module doc at `:25-29`.

13. **`route` is a 7-parameter, `#[allow]`-suppressed, untyped-tuple dispatcher** — a shape rust-poc never uses, plus a suppression that hides the real problem.
    `agentarena/src/serve.rs:183` (`#[allow(clippy::too_many_arguments)]`), `:184-192` (signature), `:310-319` (`route_with_id` repeats 6 of 7), return `(u16, Value)`.
    Fix: one `struct Ctx<'a> { options: &'a ServeOptions, events: &'a Events, live: &'a Arc<Mutex<HashMap<String, LiveRun>>> }` passed as `&Ctx`, and delete the `#[allow]`.

14. **Typed summary discarded, JSON rebuilt by hand.** `fn list_runs(dir: &Path) -> Vec<Value>` then `out.push(json!(trace.summary()))` — serialising a typed struct only to rewrap it in `Value`, and sorting by string key lookup.
    `agentarena/src/serve.rs:449` (signature), `:465` (`json!(trace.summary())`), `:467` (`sort_by_key(|run| Reverse(run["startedAt"].as_i64().unwrap_or(0)))`).
    Fix: `fn list_runs(dir: &Path) -> Vec<TraceSummary>`, sort on `started_at`, let `json!` serialise once.

15. **`base36` duplicated across crates with different guards.** Identical body, two copies, no shared home.
    `agentarena-core/src/ids.rs:24-37` (`fn radix36(value: u32)`) vs `agentarena/src/serve.rs:552-564` (`fn base36(mut n: i64)`, guard `n <= 0` vs `value == 0`).
    Fix: make `ids::radix36` public and call it; or `pub fn base36(n: i64)` in `ids` and delete the serve copy.

16. **`orca.rs` is a byte-identical duplicate (203 lines) and `rust-poc` does not depend on `agentarena-core`**, so the two copies will drift on the next change.
    `agentarena-core/src/orca.rs` ≡ `rust-poc/src/orca.rs` (md5 `9b9f699595d49e9f982d0504253fd59f`); `rust-poc/Cargo.toml` has no `agentarena-core` dependency; `agentarena-core/tests/incremental.rs` is a 12-line delta of `rust-poc/tests/incremental.rs`.
    Fix: add `agentarena-core = { path = "../agentarena-core" }` to `rust-poc/Cargo.toml`, delete `rust-poc/src/{orca,session}.rs` and its test, or delete `rust-poc/` now that the port has landed.

17. **No workspace root: three `Cargo.lock`s, three `cargo test` invocations, and nothing pins the crates together.**
    No root `Cargo.toml`; `agentarena/Cargo.toml:13` is the only `path` dep.
    Fix: root `Cargo.toml` with `[workspace] members = ["agentarena", "agentarena-core"]`, then one `cargo test --workspace`.

## NICE-TO-HAVE

18. `unicode-width = "0.2"` is an unused dependency in **both** crates — zero `UnicodeWidth*` uses anywhere. `agentarena/Cargo.toml:21`, `rust-poc/Cargo.toml:14` (inherited). Fix: delete both.
19. `serde = { … features = ["derive"] }` unused in `agentarena` — no `Serialize`/`Deserialize` in `agentarena/src`. `agentarena/Cargo.toml:18`. Fix: delete the dep (keep `serde_json`).
20. `chrono` reachable but re-implemented: `chrono::Utc::now().timestamp_millis()` at `agentarena/src/serve.rs:507,547` duplicates `fn now_millis()` in `agentarena-core/src/adapt.rs:891`. Fix: export `now_millis`.
21. Same `by_id` index built three times in one file. `agentarena-core/src/tree.rs:244,307,452`. Fix: build once, pass down.
22. Two `enum → &'static str` / `&str → enum` pairs whose `parse` halves are never called. `agentarena-core/src/model.rs:51` (`SpanKind::parse`), `:263` (`LinkKind::parse`) — 0 call sites, while `as_str` is used widely. Fix: delete both `parse`, or wire them through `#[serde(rename_all)]` already present.
23. Dead public surface inherited from the PoC: `#[allow(dead_code)] pub fn children_map` `agentarena-core/src/session.rs:442-443`; `Session::empty` called only from a test (`agentarena/src/main.rs:418`, defined `agentarena-core/src/session.rs:206`). Fix: delete `children_map`; keep `empty` but note it is test-facing.
24. `spans.clone()` exists only to feed the SSE frame. `agentarena/src/serve.rs:355` (`run.add_spans(spans.clone())`) against `fn add_spans(&mut self, spans: Vec<Span>)` `:533`. Fix: `add_spans(&spans)` taking `&[Span]`, keep the owned vec for the broadcast.
25. Doc table omits a real route. `agentarena/src/serve.rs:12-23` lists 12; `("GET", "/api/runs/live")` at `:299` is undocumented. Fix: add the row.
26. Fully-qualified type in a public signature while the module imports normally. `agentarena-core/src/resolve.rs:82` (`&std::collections::HashSet<String>`). Fix: `use std::collections::HashSet;` and `&HashSet<String>`.
27. Unexplained integer-width change against the PoC carried into a test: `Row::turn: usize → u32`. `rust-poc/src/ui.rs:46` (`pub turn: usize`) vs `agentarena-core/src/resolve.rs:59` (`pub turn: u32`); forces `let turns: Vec<u32>` at `agentarena-core/tests/incremental.rs:172`. Fix: comment the choice (counts are bounded) or keep `usize`.
28. Two `Header::from_bytes(...).unwrap()` in a request path — provably infallible today, but a panic surface the PoC never has. `agentarena/src/serve.rs:617-618`, `:174`. Fix: hoist both to `static` `Header` consts or `unwrap_or_else(|_| unreachable!())`… simplest: build the two constant headers once with `Header::from_bytes(…).expect("static header")` at module scope.
29. `Mutex::lock().unwrap()` on every live-map access — 8 sites, all poison-panic surfaces where the PoC has zero `unwrap` in `src`. `agentarena/src/serve.rs:195,272,282,300,351` (plus `:96,101,106` on `Events`). Fix: `lock().unwrap_or_else(|e| e.into_inner())`, which is the correct recovery for a pure-data mutex.
30. `.editorconfig` says `indent_size = 2`; all Rust is 4 and `rustfmt` default is 4. Not a code fault — do **not** "fix" Rust toward 2 spaces; if anything add `[*.rs] indent_size = 4`.

## CONVENTIONS DERIVED FROM rust-poc

Derived from all 6 PoC source files + 1 test file (`rust-poc/src/{lib,main,orca,session,ui}.rs`, `rust-poc/tests/incremental.rs`), then applied as the yardstick above.

- **Errors**: one binary `io::Result` convention, no error enum, no `anyhow`, no `thiserror`, anywhere in the repo. `fn main() -> io::Result<()>` (`rust-poc/src/main.rs:31`), `fn check(root: &PathBuf) -> io::Result<()>` (`:59`).
- **Panics**: zero `unwrap()`/`expect()`/`panic!` in `rust-poc/src`. Tests use `.unwrap()` freely. → Any `unwrap` in `src/` is a departure; `agentarena-core/src` honours this (0), `agentarena/src/serve.rs` does not (11).
- **Silent failure**: allowed, but *counted*, never erased — `pub bad_lines: u32` incremented per bad line (`rust-poc/src/session.rs:100,264`), ported and enriched to `BadLine { line, text }` (`agentarena-core/src/adapt.rs:49,79,84`). Erasing a failure (`.ok()`, `Value::Null`) is against the house style.
- **`let _ =`**: only for side-effect-only calls (`rust-poc/src/main.rs:172`, `rust-poc/src/ui.rs:209,588`) — never to park a dead value.
- **Doc comments**: every `//!` file header is prose explaining judgement calls, not a summary (6/6 in PoC, 15/15 honoured here — this axis is clean). `///` on items is sparse: 28 of 51 PoC `pub` items undocumented, 35 of 107 here — same ratio, no requirement to document everything.
- **Dead code**: `#[allow(dead_code)]` is acceptable *when a doc comment justifies it* (`rust-poc/src/ui.rs:107`, `rust-poc/src/session.rs:404`). Suppressing a lint to keep unused code without justification is not.
- **Tests**: unit module only where the code is pure and local (`rust-poc/src/orca.rs:175`); everything structural is an integration test in `tests/`. Test names are long descriptive sentences, often the assertion itself. Shared fixtures are plain `fn`s at the top of the file (`fn tmpdir(tag: &str) -> PathBuf`, `fn header()`, `fn user(...)`), not a framework.
- **Naming/layout**: methods `Store::scan(&mut self) -> bool`, `Session::refresh`; free functions `ui::project`, `ui::visible`, `session::first_line`, `session::clip`; `// ---- section ----` banner comments to delimit areas in long files (`rust-poc/src/ui.rs:243,690`).
- **Lints**: no `#[must_use]` anywhere, no `#![deny]`, no `clippy.toml`, no lint config in any `Cargo.toml`. Clippy posture is "tolerated but rare" — 2 warnings in 2101 lines, so new code should not exceed that.
- **Formatting**: `rustfmt` defaults are the standard (4-space, 100 col); no `rustfmt.toml`. `.editorconfig`'s 2-space rule is a JS artefact and does not apply to Rust.
- Also legitimate in-tree idiom, not a departure: `let _ = request.respond(...)` (`agentarena/src/serve.rs:175,620`) mirrors `rust-poc/src/main.rs:172`. Inherited, not new.

Clean axes, one line each: doc-comment style, module layout (`lib.rs` re-exports + thin `main.rs`, mirroring `rust-poc/src/lib.rs`), test naming, test fixture style, error-type choice (no `anyhow`/`thiserror` introduced), `#[must_use]`/lint-config posture, banner comments.

## EVIDENCE

Method: HEAD `3622ae0` extracted to `/tmp/b1head` and measured there, because the live worktree had concurrent uncommitted `cargo fmt` + span-merge edits (`git status` showed all 12 core files modified and `cargo fmt --check` already at 0 diffs for both new crates). Every number below is HEAD.

**`cargo fmt --check` (Diff count per file)**
- `rust-poc/` = **37**: `src/ui.rs` 12, `tests/incremental.rs` 13, `src/session.rs` 8, `src/main.rs` 3, `src/orca.rs` 1.
- `agentarena-core/` = **79**: `src/adapt.rs` 14, `tests/incremental.rs` 13, `tests/tree_contract.rs` 12, `tests/adapt_contract.rs` 11, `src/tree.rs` 8, `src/session.rs` 8, `src/model.rs` 5, `src/discover.rs` 4, `src/resolve.rs` 2, `src/orca.rs` 1, `src/ids.rs` 1.
- `agentarena/` = **19**: `src/ui.rs` 9, `src/serve.rs` 8, `src/main.rs` 2.
- In the live worktree (uncommitted fmt pass applied) both new crates are already at **0**; `rust-poc` stays at **37**.

**`cargo clippy --all-targets` (lint + location, via `--message-format=json`)**
- `agentarena-core`: 3 — `clippy::field_reassign_with_default` `src/adapt.rs:971`; `clippy::unnecessary_sort_by` `src/discover.rs:100`; `clippy::unnecessary_sort_by` `src/session.rs:621`.
- `agentarena`: 6 — `unused_imports` `src/main.rs:390`; `clippy::field_reassign_with_default` `src/main.rs:90`; `clippy::ptr_arg` `src/main.rs:110`; `clippy::unnecessary_to_owned` `src/serve.rs:168`; `clippy::while_let_loop` `src/serve.rs:434`; `clippy::useless_format` `src/ui.rs:479`.
- `rust-poc` baseline: 2 — `clippy::ptr_arg` `src/main.rs:59`; `clippy::unnecessary_sort_by` `src/session.rs:583`.
- All suites green: core 50 tests (5 + 21 + 6 + 18), bin 12 (4 main + 6 serve + 2 ui).

**`unwrap()/expect()/panic!` on a request path in `serve.rs`** — 11 in `src`, 0 in `rust-poc/src`.
`Events`: `:96`, `:101`, `:106`. Live map: `:195`, `:272`, `:282`, `:300`, `:351`. Headers: `:617`, `:618`, `:174`. Test-only: `:714,733,734,744`. No `panic!`/`todo!`/`unimplemented!`/`unreachable!` in either new crate.

**Blocking IO inside a lock** — none at HEAD. Correct pattern at `agentarena/src/serve.rs:351-357`: parse outside, `let mut guard = live.lock().unwrap()`, mutate `:355`, explicit `drop(guard)` `:356`, broadcast `:357`. (`MutexGuard` never held across a broadcast: confirmed, single site, correct.) Note: the uncommitted worktree diff moves a `merge_patch` parse loop *inside* the guard — a regression that would break this, introduced after HEAD.

**`tiny_http` blocking model** — thread-per-request on top of the library's pool; no timeouts exist to set.
`for request in server.incoming_requests()` `:134` → `thread::spawn(move || handle(...))` `:140-146`. `tiny_http` 0.12 runs an accept thread plus `util::TaskPool` (`MIN_THREADS = 4`, spawns more when none idle — `src/util/task_pool.rs:30,69`), so the effective model is unbounded threads, each tied to one connection. `Server::recv_timeout` exists (`src/lib.rs:389`) but is unused, and there is **no** socket read/write timeout API anywhere in the crate (no `set_read_timeout`/`SO_RCVTIMEO`). SSE therefore pins one OS thread per open tab indefinitely, kept alive by the 15 s keep-alive thread `:126-132` that is never joined. No connection cap.

**SSE framing** — hand-written status line `agentarena/src/serve.rs:425-431` (`HTTP/1.1 200 OK`, `Content-Type: text/event-stream`, no `Content-Length`, no `Transfer-Encoding: chunked`). Matches the node server's headers (`packages/server/src/server.ts:85-96`), so parity holds; the tradeoff is documented at `:411-418`.

**Test coverage shape**
- Unit modules: `agentarena-core/src/discover.rs:154` (1), `ids.rs:39` (2), `orca.rs:175` (2, copied verbatim from `rust-poc/src/orca.rs:175`), `agentarena/src/main.rs:387` (4), `serve.rs:681` (6), `ui.rs:656` (2).
- **Zero unit tests**: `agentarena-core/src/{adapt,model,resolve,session,tree}.rs`, `lib.rs`.
- Integration: `agentarena-core/tests/adapt_contract.rs` (21), `tree_contract.rs` (18), `incremental.rs` (6).
- **HTTP layer untested**: grep over `serve.rs:681+` shows tests touch only `safe_name`, `percent_decode`, `query_param`, `base36`, `save_trace`, `load_run`, `list_runs`, `LiveRun`. `route`, `route_with_id`, `handle`, `stream_events`, `resolve_static`, `mime_for`, `send_json`, `read_json` are called by no test.

**Size**: new Rust **6426** lines (`agentarena-core/src` 3573 + `agentarena-core/tests` 915 + `agentarena/src` 1938) vs PoC **2101** (`rust-poc/src` + `tests`, per `wc -l`) — 3.1× the code, 4.5× the clippy warnings.

**CI**: `.github/workflows/ci.yml` runs `pnpm install/typecheck/test/build` only — no `cargo fmt`, `cargo clippy`, or `cargo test` job, which is why every item above is invisible to the PR.

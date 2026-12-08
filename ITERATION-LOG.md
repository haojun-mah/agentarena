# agentarena self-improvement log

Ten iterations of the self-improve loop against this repo. Each iteration is one
small, real change: a defect or measured problem found by reading the code,
fixed, and proven with two **executed** arms of the same tree (baseline = source
change stashed, candidate = source change applied). Nothing here is a claim the
harness did not observe: every verdict below is built from the exit codes and
stdout of `pnpm -r --no-bail run test`, `pnpm -r run build` and
`pnpm -r run typecheck`, with the sha256 of that output recorded in the
iteration's results file.

Loop: `run` (Generator + adversarial Verifier) → `reflect` (Coach lesson) →
`curate` → `evaluate` (isolated baseline/candidate arms on real cases) →
`promote` (autonomy 2: owner-approved). Workspace state lives in
`.self-improve/` (git-ignored). Evidence per iteration:
`.self-improve/work/iter<N>/{baseline,current}/`.

Baseline for iteration 1: 76 tests, typecheck clean.

---

## Iteration 1 — `subtreeOf` was O(n·subtree), recursive, and unordered

**Stage that promoted it:** run `run_mxesylry_eb3d9390c93f` (verdict pass, 3/3
checks) → lesson `lesson_mxesyr5p_31701d0c8695` → evaluate case
`subtree-linearity` (baseline fail 0.50 → candidate pass 0.95, delta +0.450, no
critical regression) → `promote --approve` → **brain v1**.

**Problem.** `packages/schema/src/tree.ts` `subtreeOf(spanId, spans)` rebuilt the
parent map and then resolved every visited node with `spans.find(...)` *inside*
the recursion: O(n · subtree) per call. It also recursed once per node, so a
20k-span session chain (pi writes one entry per step, chained) threw
`RangeError: Maximum call stack size exceeded` — the whole view died. Child order
was raw input order, so a derived subtree did not read like the tree above it,
and a cyclic parent chain recursed forever.

**Change.** `packages/schema/src/tree.ts:344` — build `byId` and `byParent` once,
sort each child list by `start` (same order `buildForest` uses), and walk with an
explicit stack plus a `seen` set.

**Evidence.**
- Baseline arm (source stashed, new tests present): `pnpm -r --no-bail run test`
  exit 1 — 76 passed, 3 failed. The three failures are exactly the new
  regression tests: `orders children by start time`, `survives a cyclic parent
  chain`, `stays linear on a wide, deep trace` (the last one dies with
  `RangeError: Maximum call stack size exceeded` at 20k spans).
- Candidate arm: `pnpm -r run test` exit 0 — 79 passed, 0 failed;
  `pnpm -r run build && pnpm -r run typecheck` exit 0.
- Regression tests added: `packages/schema/test/tree.test.ts`
  (`orders children by start time, like the tree above it`,
  `survives a cyclic parent chain instead of recursing forever`,
  `stays linear on a wide, deep trace`).


## Iteration 2 — one malformed search url killed the whole fetch node

**Stage that promoted it:** run `run_mxet5xku_a9f7534e3276` (verdict pass, 3/3,
score 0.88) → lesson `lesson_mxet5ziy_908317fd53c0` → evaluate cases
`fetch-bad-url` **and** the re-executed iteration-1 suite case
`suite:lesson_mxesyr5p_31701d0c8695:subtree-linearity` (both 0.50 → 0.95, no
critical regression) → `promote --approve` → **brain v2**.

**Problem.** `packages/arena/src/runner.ts:203` built each page span's name with
`new URL(result.url).host` on the line *before* the `try` meant to contain that
page's failure. A search driver returns whatever the index held, so one url with
no scheme threw out of the loop: every remaining page was skipped, the fetch node
was recorded as `error`, and the downstream llm node was handed pages that were
never fetched. Reproduced on the unmodified runner with a probe on the default
spec (analyse swapped for fetch, one `"not a url"` result): `ERRORS:["Invalid
URL"]`, zero page spans, node span `error`.

**Change.** `packages/arena/src/runner.ts` — added `urlHost(url)` which falls back
to the raw string when `new URL` throws, and used it for the span name so the
parse can no longer escape the per-page `try`.

**Evidence.**
- Baseline arm (runner.ts stashed, new tests present): `pnpm -r --no-bail run
  test` exit 1 — 80 passed, 1 failed: `survives a result whose url does not
  parse` (`expected [] to include 'not a url'` — the fetch driver was never
  reached). Note the second new test (`runs fetch nodes at all`) passes in both
  arms by design: it guards the opposite direction, that fetch does something.
- Candidate arm: `pnpm -r run test` exit 0 — 81 passed, 0 failed; typecheck
  exit 0.
- Tests added: `packages/arena/test/runner.test.ts` → `survives a result whose
  url does not parse` (asserts the bad url is attempted, its neighbour still
  fetches, one page span per attempt, the bad page is its own `error` span with
  `attributes.url`, those errors are counted on the run, the node is `ok`, and
  the answer is still produced) and `runs fetch nodes at all`.

## Iteration 3 — a bad request body answered "the server is broken"

**Stage that promoted it:** run `run_mxete5zg_db20ffee1ca2` (verdict pass, 3/3,
score 0.90) → lesson `lesson_mxete9k9_ea8e820d2434` → evaluate case
`server-client-faults` plus both re-executed suite cases (all 0.50 → 0.95, no
critical regression) → `promote --approve` → **brain v3**.

**Problem.** Two places in `packages/server/src/server.ts` made a client's
mistake look like a server fault.
1. `readJson` returned `JSON.parse(...)` unguarded, so one bad character in a
   POST body threw into the generic catch and answered
   `500 {"error":"internal"}`. A 500 is what a viewer retries or reports; the
   request will fail identically forever.
2. The DELETE handler used `rm(..., { force: true })`, which succeeds on a
   missing file, so deleting a run that was never saved answered `200
   {"deleted":…}`. The viewer drops a row it still has, and no client can tell
   success from a no-op.

Probed on the unmodified server (`port: 4599`, temp data dir):
`malformed json -> 500 {"error":"internal",…}`, `delete missing -> 200
{"deleted":"does-not-exist"}`, `delete again -> 200 …`.

**Change.** `packages/server/src/server.ts` — a `ClientError` carrying an HTTP
status and a stable code; `readJson` raises `400 invalid_json` (keeping the
parse detail) and `413 body_too_large`; the top-level catch maps `ClientError`
ahead of the 500; DELETE goes through `deleteRun()`, which reports whether a
file was actually removed, so an unknown run is `404 run_not_found` and a real
one succeeds exactly once.

**Evidence.**
- Baseline arm (server.ts stashed, new tests present): `pnpm -r --no-bail run
  test` exit 1 — 81 passed, 3 failed: `rejects a body that is not JSON with 400
  invalid_json`, `answers 404 when deleting a run that does not exist`,
  `answers 200 exactly once for a run that exists`. (A fourth new test,
  `still saves a well-formed run after rejecting a broken one`, passes in both
  arms by design: it guards that the 400 path does not wedge the handler.)
- Candidate arm: `pnpm -r run test` exit 0 — 84 passed, 0 failed; typecheck
  exit 0.
- Tests added: `packages/server/test/server.test.ts` → the four
  `client faults are 4xx, not 500` cases.

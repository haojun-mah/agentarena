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


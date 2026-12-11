#5  self-improve round 2: eight evidence-gated iterations on the trace pipeline
head: agentarena/self-improve-2 -> agentarena/self-improve

Round 2 of the evidence-gated self-improve loop, stacked on the audited round-1 head
(`agentarena/self-improve` @ `5b78548`) rather than on `main`, so it can be reviewed
against the state the fairness audit already passed.

Every iteration is one small, real change with a defect proven before it is fixed, and is
judged by **two executed arms of the same tree**:

* **baseline arm** — the iteration's source change stashed, its new regression tests
  present and failing;
* **candidate arm** — the same tree with the change applied.

Scores are never literals: `loopctl.py` computes them from the recorded exit codes and the
sha256 of each witness's output. All earlier lessons are re-executed as regression cases on
every promotion, so each iteration's evaluation carries the whole historical suite.

| # | Defect | Where | Tests before → after |
| --- | --- | --- | --- |
| 11 | every tree projection recursed per depth; a 6k-entry session threw `RangeError` | `packages/schema/src/tree.ts` | 123 → 128 |
| 12 | a cyclic `next` edge validated clean and ran 2 of 4 nodes | `packages/schema/src/arena.ts` | 130 → 135 |
| 13 | a nested loop ran 2 passes of the 6 it drew; `maxRounds` past 12 was clamped and reported as honoured | `packages/arena/src/runner.ts`, `packages/schema/src/arena.ts` | 136 → 143 |
| 14 | formatters chose a unit from the raw value then rounded inside it (`60.0s`, `1m 60s`, `1000k`, `1024.0 KB`, `+-1500ms`); the viewer had no tests at all | `apps/viewer/src/lib/format.ts`, `apps/viewer/package.json` | 152 → 161 |
| 15 | the model prompt was one argv entry, so a prompt past 128 KiB threw `spawn E2BIG`; start failures reported a bare `spawn … ENOENT` | `packages/arena/src/drivers.ts` | 162 → 166 |
| 16 | a delete that failed (read-only `runs/`) answered `404 run_not_found` while `GET` on the same id still served the file | `packages/server/src/server.ts` | 167 → 169 |
| 17 | a node limit of `-1` collected 4 of 5 results (`slice(0, -1)`: one short) and `"abc"` collected none of 5, both reporting `errors: []` | `packages/schema/src/arena.ts`, `packages/arena/src/runner.ts` | 171 → 178 |
| 18 | `TimelineView` spread every span into `Math.min`/`Math.max`, throwing `RangeError` at ~130k spans — the default view for large traces, with no error boundary, on traces the server's 32 MiB cap admits | `apps/viewer/src/components/TimelineView.tsx`, `packages/schema/src/tree.ts` | 181 → 187 |

Each before/after pair is that iteration's own baseline/candidate arm, not a single
continuous measurement — the suite grew during the round, which is why the before-column
climbs (123, 130, 136, 152, 162, 167, 171, 181).

The `-1` figures differ between contexts because they are measured on different search sets
and both are right: `slice(0, -1)` drops exactly the last element, so a 10-result probe
collects 9 and the 5-result runner case collects 4.

Eight iterations, eight promotions, brain v11 → v18. Iteration 18 exists because the round-2
audit (PR #6) showed this branch's stated reason for leaving the `TimelineView` crash was
false: a 140,000-span trace POSTs to a server built from this branch (201 Created), reads
back through `GET`, and throws in the timeline. The defect was real and reachable, so it is
fixed here rather than re-worded. One defect remains genuinely open and is named in
`ITERATION-LOG.md` instead of being padded into an iteration: running `cat` as the model
command reports `cat failed: error: unexpected argument '-p' found`, which describes the
symptom rather than saying "that is not pi".

## Verification

```
pnpm -r --no-bail run test                          # 187 passed, 0 failed (schema 57, viewer 22, arena 34, pi-trace 33, server 41)
pnpm -r --filter './packages/**' run build          # exit 0
pnpm -r run typecheck                               # exit 0
```

CI's pre-existing `packages/arena/src/cli.ts` typecheck errors on `main` are documented and
untouched by this branch.

## Notes for the fairness checker

* Raw evidence for every arm is under `.self-improve/work/iter<N>/{baseline,current}/`:
  `tests.txt`, `build.txt`, `typecheck.txt`, `gate.txt` with their `.exit` codes, plus
  `results.json` and `ablation-results.json`.
* `.self-improve/` is git-ignored (loop state is not product), matching round 1.
* Iteration 14 added the round's only new devDependency (`vitest` in `apps/viewer`), which
  is why `pnpm-lock.yaml` changed.
* Iteration 16's two permission-dependent tests are `skipIf(root)`: a read-only directory
  restrains nobody as root, and CI runs as a non-root runner. Its promotion rests on
  evaluation v1, recorded before that guard; both arms were re-run afterwards with identical
  numbers and the immutable v1 record was left as it stands, which is stated in the log.
* Iteration 17's measurement of the pre-fix behaviour was a throwaway test inside
  `packages/arena` (plain `node --experimental-strip-types` cannot import these modules), so
  the surviving cases are re-executed as real runner tests rather than as a script.
* Iteration 18's evaluation v1 was sealed while its viewer test still rendered 130,000 spans
  (185-test candidate arm); the test was then reduced to 1,500 spans with a `spanExtent` spy,
  both arms re-run (baseline 181/6 failed, candidate 187/0 failed), and the accepted lesson
  cannot be re-evaluated — so v1 stays as history and the log discloses the difference, as it
  does for iterations 14 and 16.
* The `no-regression` gate was extended in this batch to compare test **counts** as well as
  failing names (a vanished test was previously invisible); all fourteen recorded gate outputs
  re-run byte-identically under the change, so no sealed hash was invalidated. The harness is
  gitignored with the rest of `.self-improve/`, so that fix lives in the local harness and the
  log carries the tamper/re-run evidence.
* `ITERATION-LOG.md` carries one entry per iteration with the promoting stage chain
  (`run → reflect → curate → evaluate → promote`), the arm numbers, and an honest-limits
  section; it states plainly where a measurement is a probe against a real binary rather
  than a suite test.




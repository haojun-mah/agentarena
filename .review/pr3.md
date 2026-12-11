#3  self-improve: ten evidence-gated iterations on the trace pipeline
head: agentarena/self-improve -> main

Ten iterations of a self-improvement loop against this repo, one commit each, all
promoted through the loop's evidence gates rather than written in one pass. Every
iteration names a concrete defect found by reading the code, and proves it with
**two executed arms of the same tree**: a baseline arm (source change stashed,
this iteration's new regression tests present — they must fail) and a candidate
arm (change applied — everything must pass). Verdicts come from real exit codes
and the sha256 of the test output, not from prose.

`ITERATION-LOG.md` documents each iteration: what changed, where, the evidence
from both arms, and which stage of `run → reflect → curate → evaluate → promote`
carried it.

## Iterations

| # | Defect | Where | Suite |
| --- | --- | --- | --- |
| 1 | `subtreeOf` was O(n·subtree), recursive, and ordered siblings by Map insertion instead of start time | `packages/schema/src/tree.ts` | 76 → 79 |
| 2 | a malformed search URL was parsed outside the per-page `try`, killing the whole fetch node | `packages/arena/src/runner.ts` | 79 → 81 |
| 3 | a bad request body answered 500 "server broken"; DELETE answered 200 for a run that was never there | `packages/server/src/server.ts` | 81 → 84 |
| 4 | a `?cwd=` filter that matched nothing returned a different project's session | `packages/pi-trace/src/discover.ts` | 84 → 93 |
| 5 | a span with an unknown kind or status was accepted in silence, then rendered with no colour or label | `packages/schema/src/tree.ts` | 93 → 96 |
| 6 | a missing built asset was answered with the SPA shell — 200, `text/html`, blank page naming the wrong cause | `packages/server/src/server.ts` | 96 → 101 |
| 7 | ingest answered 201 for ids it could not serve back, and 500 for ids it merely disliked | `packages/server/src/server.ts` | 101 → 106 |
| 8 | live span ingest accepted anything; an id-less span then emptied the tree and the timeline while totals still counted it | `packages/server/src/server.ts` | 106 → 110 |
| 9 | the sidebar labelled every project with a path that does not exist (the session dir encoding maps `-` and `/` alike) — wrong for 23 of 33 real sessions | `packages/pi-trace`, `apps/viewer` | 110 → 116 |
| 10 | a run file truncated by an interrupted write was reported as "no such run", and writes were not atomic | `packages/server/src/server.ts` | 116 → 123 |

## Final state

- `pnpm -r run test` — **123 passed, 0 failed** (four packages)
- `pnpm -r run build`, `pnpm -r run typecheck` — clean
- Self-improve brain: **v10**, 10 lessons, 10/10 accepted; each iteration
  re-executed every earlier lesson's regression suite as a case instead of
  assuming it still held (25 suite cases total across the ten evaluations)

## Notes on the record

- Iteration 10's source change was briefly committed under iteration 9's message
  with no tests and no log entry. That commit was reset before it was pushed and
  rebuilt as a proper iteration with executed arms, its own tests, and its own
  entry — the history on this branch is the corrected one.
- In iteration 10 a test exposed a real gap in the fix itself (the unreadable-run
  message named the parse error but not the file). The source was changed, not
  the test.
- `.self-improve/` is git-ignored; the raw arms, `results.json` and the output
  sha256 each verdict was derived from live there on the machine that ran it.


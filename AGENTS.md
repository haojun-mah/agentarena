# Agent instructions — agentarena

## Delegated changes (`/delegate`, `orca-delegate`)

This repository is changed through `orca-delegate` runs. A run is a plan of units in
`.delegate/<slug>/`, each unit a supervised worker in its own worktree and branch.

**Child branches reach the parent only through the gate.** The order is always:

1. `orca-delegate review --unit <id>` — spawns the Tier-2 reviewer against the child's
   diff, base = the parent branch at the time the child branched.
2. `orca-delegate record-verdict --unit <id> --verdict APPROVED|NEEDS_CHANGES --sha <sha>`
   — records the verdict for that exact commit in `ledger.tsv`.
3. `orca-delegate integrate --unit <id>` — verifies the live child HEAD matches an
   APPROVED ledger row, merges, runs the unit's verify command, releases the worker.

Never `git merge`, fast-forward, cherry-pick or `git reset` a child branch into the
change branch. Two things break when you do, and neither is visible afterwards:

- **Review sees nothing.** `review` diffs `base...headSha`. Once the child is merged into
  the parent, the merge-base collapses to the child's own head and the diff is empty —
  the reviewer is asked to approve zero files and will pass. The code lands unreviewed
  while every status line says reviewed.
- **The ledger lies.** A merged child with no verdict row makes `orca-delegate status`
  disagree with the tree, so nobody can tell which commits were actually reviewed.

If a hand merge happens by accident, stop and review what landed before continuing.

### Before reporting a delegated run complete

Run `orca-delegate verify-integration`. It cross-checks the manifest against real git and
the ledger: `OK` means every child reached the parent through the gate; `UNREVIEWED` or
`MERGED_BY_HAND` names the branches that did not. Do not report a run finished while it
exits non-zero. (If the command is not present in the installed `orca-delegate`, say so
and finish the rest of the predicate rather than waiting.)

### A worker's PASS is a claim, not evidence

Read the child worktree and the diff, and run the verify command yourself before
recording a verdict. Workers have reported PASS on code with a defect visible in the
diff (e.g. React state read from the DOM at render time so a toggle never re-rendered).

## Design contract

`docs/design-bones.md` is binding for anything touching `apps/viewer`. It is enforced by
`apps/viewer/test/design.test.ts`, which reads source text rather than rendering.

- A gate is never weakened, skipped or deleted to make the suite green. If the code
  violates the contract, the test stays red. Report `Status: ISSUES` with the anchor.
- The gates are written before the restyle lands on purpose: a green suite then means
  the contract holds, not that the tests were written to match whatever the code did.
- Explicit non-goals are part of the contract. Example: the masthead wordmark stands
  alone — no icon, glyph, dot or square beside it (gate 14).

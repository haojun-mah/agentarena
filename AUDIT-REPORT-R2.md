# Fairness audit — `agentarena/self-improve-2` (PR #5)

Auditor: independent read-only auditor, separate worktree
(`agentarena-auditor-r2`), no communication with the improver.
Audited branch `agentarena/self-improve-2` at `1284dd0`, base
`agentarena/self-improve` @ `5b78548` (the round-1 audited head).
Audit PR references the improver's PR #5
(https://github.com/haojun-mah/agentarena/pull/5).

## Overall verdict

**PASS WITH CONCERNS.**

The technical work is real. All seven fail-before / pass-after claims reproduce
independently on my own machine, from the pushed commits, on a tree I built
myself: **14 of 14 arms, no exceptions**. No assertion was deleted or weakened
anywhere in the round. Both of round 1's concerns that round 2 claimed to have
fixed are genuinely fixed, and I verified that by tampering rather than by
reading the tool. Both round-1 "before merge" asks are discharged in a commit
that does exactly what was asked.

The concerns are narrower than round 1's and are almost entirely about *what the
record says*, not about whether the improvements are real. The one that matters
most: **a defect the record deliberately left unfixed is justified with a claim
that is false**, and that false justification is repeated in PR #5's own body.
The defect is real; the reason given for not fixing it is not true.

| Axis | Verdict |
| --- | --- |
| Clarity of claims | Pass — specific, falsifiable, file-and-line anchored (with one exception, F2-R2) |
| Evidence | Pass — all 14 arms re-executed independently, all match; 42/42 recorded hashes verified |
| Fairness of gates | Pass — scores now genuinely computed (C1 fixed), `no-regression` now computed (C2 fixed); residual blindness to disappearing tests, F3-R2 |
| Scope | Pass — 7 focused commits, 609 src lines added / 108 deleted across 7 source files, no rewrites |
| Honesty of the record | **Concern** — one falsified justification (F2-R2), one undisclosed arm rewrite (F1-R2), one inverted code quote (F4-R2) |
| Verdict | **PASS WITH CONCERNS** |

## What I independently reproduced

Clean build of `1284dd0` in my own worktree (`pnpm install --frozen-lockfile`,
then build, then test):

```
pnpm -r --no-bail run test   -> exit 0   178 passed / 0 failed
                              schema 52, viewer 18, arena 34, pi-trace 33, server 41
pnpm -r --filter './packages/**' run build -> exit 0
pnpm -r run typecheck        -> exit 0
```

Every figure in the PR body's Verification block is exactly right, including the
per-package split, which I recomputed from my own run rather than the improver's
files.

### All seven iterations, rebuilt from scratch

Method (same as round 1, described in the appendix): hard reset to the commit,
then revert **only that commit's `src/` files** to its parent and rebuild — so
the iteration's own new tests are present and failing against pre-fix source —
then restore and re-run.

| Iter | Commit | Baseline (mine) | Candidate (mine) | Claimed | Match |
| --- | --- | --- | --- | --- | --- |
| 11 | `80e772e` | 5 failed / 123 passed | 0 / 128 | 123 → 128 | yes |
| 12 | `1c2b092` | 5 / 130 | 0 / 135 | 130 → 135 | yes |
| 13 | `d19c415` | 7 / 136 | 0 / 143 | 136 → 143 | yes |
| 14 | `d9264a4` | 9 / 152 | 0 / 161 | 152 → 161 | yes |
| 15 | `db331db` | 4 / 162 | 0 / 166 | 162 → 166 | yes |
| 16 | `8685937` | 2 / 167 | 0 / 169 | 167 → 169 | yes |
| 17 | `1284dd0` | 7 / 171 | 0 / 178 | 171 → 178 | yes |

14/14. Baseline arms fail, candidate arms pass, build and typecheck clean in
every arm. The counts match the improver's own stored arms arm for arm and the
per-package split in each log section's "Candidate arm" line.

**A property I checked independently and that holds in all seven:** the tests
failing in a baseline arm are, in every case, *newly added by that commit* and
present nowhere in the parent tree. I verified this by grepping each failing
test's title text out of commit `N~1` — 39 of 39 baseline failures across the
seven iterations are absent from the parent. No pre-existing test regresses in
any baseline arm. No arm reports a skipped or todo test.

### No assertion deleted or weakened

The entire round's diff against `5b78548` removes **three** lines from test
files, all of them import statements:

```
-import { describe, expect, it } from "vitest";
-import { parseKetchResults } from "../src/drivers.js";
-import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
```

Not one `expect(` or `assert` line is deleted anywhere. Assertion counts rise in
every file that changed: `tree.test.ts` 41→62, `arena.test.ts` 15→56,
`runner.test.ts` 49→69, `format.test.ts` 0→68, `drivers.test.ts` 6→13,
`server.test.ts` 93→102. Test-file diffs are insertions only (viewer 171/0,
arena/runner 240/0, schema/arena 218/0, schema/tree 73/0; drivers 80/2 and
server 62/1 where the two deleted lines are the superseded imports above).
No `it.only`, no `it.todo`, no timeout inflation, no vitest or tsconfig change
to make things pass. The only conditional guard in the round is iteration 16's
two `skipIf`, discussed below.

## Status of round 1's concerns

| Round-1 concern | Round-2 status |
| --- | --- |
| **C1** scores hardcoded (`verdict(checks, 0.5/0.95)`) | **Fixed.** See below. |
| **C2** `no-regression` self-asserted from `meta.json` | **Fixed**, with a residual gap (F3-R2). |
| **C4** `ablate` never run | **Fixed.** Four ablation records now exist. |
| **C5** "typecheck clean" ≠ CI green | **Unchanged, still pre-existing.** Not addressed, not worsened. |
| **F1** an evaluation rewritten twice before passing | **Does not recur** in the shipped form; but one *undisclosed arm rewrite* of the same class (F1-R2). |
| **D1** iteration 3's numbers contradicted its evidence | **Fixed** in `3680255`. |

**C1 is genuinely fixed, and I proved it by tampering rather than reading.**
`measured_score(checks)` in `loopctl.py` is
`round(sum(1 for name in CRITERIA if checks[name]) / len(CRITERIA), 3)` — there
is no literal `0.5` or `0.95` in the file. The baseline score of 0.667 and
candidate 1.000 arise because the baseline arm's `pnpm -r --no-bail run test`
really exits 1. I ran four local tamper tests on a copy of the state:

- Fake away the baseline failure (`echo 0 > iter11/baseline/tests.exit`, output
  untouched) → **every** case flips to baseline pass 1.000. The score follows
  the exit file, not a stored value.
- `echo 1 > iter11/current/tests.exit` with the output text left showing
  "128 passed, 0 failed" → candidate drops to 0.667 with the detail string
  quoting exit 1. The verdict wins over the text.
- Delete `iter11/baseline/tests.txt` → `FileNotFoundError`. A missing witness is
  fatal, not silently zero.
- `echo 1 > iter11/current/gate.exit` → the tool refuses with
  `SystemExit: the executed regression gate exited 1 but the evidence parses to
  0; refusing to grade a contradictory arm`.

**C2 is genuinely fixed.** `regression_report()` now computes the gate: baseline
ok iff `failing_tests(baseline) − declared_new(iter)` is empty, candidate ok iff
`failing_tests(current) − failing_tests(baseline)` is empty. Positive control:
injecting a genuine `FAIL` line for a pre-existing test into `iter17`'s candidate
arm makes `loopctl.py gate 17 current` print
`1 test(s) fail here that passed in the baseline arm: … / REGRESSION` and exit 1.

**C4 is fixed.** Four ablation records under `.self-improve/ablations/`, each
with `min_material_delta: 0.1`, baseline 0.667 vs stub 0.0 — no stub false
positive. Each iteration's own `ablation-results.json` holds one case with the
same two numbers.

**Both round-1 asks are discharged** by `3680255` ("docs: correct iteration 3's
arm counts and disclose iteration 2's rejected evaluation"): iteration 3's
figures are corrected to the evidence's 82 → 85 (and iteration 4's before-figure
to 93), and the log now discloses that iteration 2's evaluation was recorded
three times in 32.7s, with the middle attempt rejected by the evaluator itself.

**F1 does not recur in the shipped record.** Two iterations (13 and 17) carry a
`v2.json`, and in both the diff against `v1.json` is the `created_at` field and
nothing else — same verdicts, same scores, same witnesses, same sha256s, written
2.7s and 2.9s apart. That is a duplicate submission, not a corrected one. No
iteration this round has a failed-then-fixed evaluation.

## Concerns

### F2-R2 — a "found and deliberately left" defect is justified with a claim that is false

Severity: highest of this round. This is the one I would require corrected before
merge, because it is a factual claim in the record and in the PR body, and it is
wrong.

The log says two defects were found and deliberately not fixed. The second:

> `TimelineView` spreads every span start and end into `Math.min`/`Math.max`,
> which throws `RangeError: Maximum call stack size exceeded` at roughly 125k
> spans — real, but **a trace that large is not a case this repo has nor can
> produce**, so it was not promoted as an iteration.

PR #5's body repeats it: *"defects whose trigger this repo cannot produce (a
~125k-span trace throwing `RangeError` in `TimelineView`'s `Math.min(...starts)`)"*.

Three measurements, all against the pushed `1284dd0`:

1. **The defect is real.** `apps/viewer/src/components/TimelineView.tsx:26-27`
   are exactly as described. My host's V8 limit for `Math.min(...arr)` sits
   between 125k and 130k elements, so "roughly 125k" is an accurate threshold.

2. **The repo can produce it, by its own front door.** The ingest cap is
   `packages/server/src/server.ts:41` `MAX_BODY_BYTES = 32 * 1024 * 1024`,
   enforced as a 413 at `:633`. A realistic span (id, traceId, parentId, name,
   kind, status, start, end, attributes) measures 228 bytes of JSON, so 32 MiB
   admits **~147,000 spans — more than the ~130k the crash needs**. I POSTed a
   140,000-span trace (17.0 MB, well under the cap) to a server built from the
   pushed commit: **201 Created**, `GET` served back all 140,000 spans, and
   replaying lines 26–27 threw `RangeError: Maximum call stack size exceeded` on
   both.

3. **The viewer's primary path has no cap at all.**
   `POST /api/sessions/load` calls `packages/pi-trace/src/discover.ts:132
   loadSessionTrace`, which is `readFile` + parse with no size limit. A
   140,000-entry pi session (25.5 MB, linear parent chain — the ordinary shape of
   a long session) loaded with **200** and returned 140,001 spans, and the same
   two lines threw the same `RangeError`.

And the consequence is worse than a broken view: `apps/viewer/src/lib/api.ts:158`
sets `LARGE_TRACE_SPANS = 120`, and `defaultViewFor()` returns `"timeline"` for
any trace above that. **The timeline is the default view for every large trace**,
and there is no error boundary anywhere in `apps/viewer/src/`. So the trace
sizes this repo can ingest send the viewer into its crashing default view with
nothing to catch it.

This is a scope decision that was narrated as an impossibility. The honest
version is: *the defect is real and reachable through both ingest paths, and I
chose not to fix it this round.* That is a perfectly good sentence. The sentence
actually written is falsified by a single `curl`.

What the two found-and-left claims get right: the `cat -p` defect (F2-R2b) is
accurately described and genuinely distinct from iteration 15's prompt-transport
change — on this host `cat` is uutils coreutils, `cat -p` prints
`error: unexpected argument '-p' found` and exits 0, so the driver reports
`cat failed: error: unexpected argument '-p' found`, exactly as the log quotes.
Leaving that one was the right call: it is a wrong-binary check, not prompt
transport, and folding it into iteration 15 would have made that iteration two
changes.

### F1-R2 — iteration 14's arm files were rewritten after the immutable evaluation record was written, and it is not disclosed

Severity: same class as round 1's F1, milder in effect.

For iteration 14, the record and the evidence on disk no longer agree on two of
six hashes:

| Arm / criterion | Pinned in `evaluations/lesson_mxfme9yj…/v1.json` | File on disk |
| --- | --- | --- |
| candidate `tests-pass` | `93e02c16593a8e74` | `b5b537758a975e2f` |
| candidate `typecheck-clean` | `da64a1c55b91e603` | `0fb5cce391c7d781` |

The timeline is unambiguous: the submission was written at **04:20:29**, the
immutable record at **04:20:39**, and the candidate arm files at
`work/iter14/current/` carry an **04:23:44–04:23:46** mtime — three minutes
*after* the record that pins their hashes was sealed. The commit itself landed
at 04:25:28.

The numbers do not move: both the record and the on-disk file say `161 passed,
0 failed`, and the per-package totals on disk sum to 161 (47+18+33+25+38). So
this is not a case of grading a nicer run. But the immutable record now
describes evidence that does not survive on disk, and unlike iteration 16's
identical situation — which the log discloses in a full paragraph, hashes and
all — this one is disclosed nowhere in the log or the PR body. A reader
verifying iteration 14 the obvious way (hash the arm, compare to the record)
gets a mismatch with no explanation available.

Iteration 16, by contrast, handles the same situation correctly: the log states
that v1 pins `a1a095e496dae6c5`, that the guard was added afterwards, that both
arms were re-run, and quotes the re-run hashes. I verified that disclosure is
accurate — v1 does pin `a1a095e4`, disk now holds `4d54fccf`, and the numbers in
both are `167 passed + 2 failed = 169` and `169 passed`. The claim "both arms
were re-run afterwards with identical numbers" is true. Iteration 14 needs the
same paragraph.

### F3-R2 — the regression gate cannot see a test that disappears

Severity: moderate; a structural limit of the fix, not an exploit.

`no-regression` compares only the *set of failing test names* between arms.
`test_counts()` parses `Tests N passed` out of the output, but nothing compares
the passed totals. So a test that is deleted, renamed away, or newly skipped in
the candidate arm is invisible to the gate as long as it does not fail.

Probe: in a copy of the state I removed one `✓ deletes a run …` line from
`iter16/current/tests.txt` and rewrote `Tests 41 passed (41)` to
`40 passed (40)`. `loopctl.py gate 16 current` still printed
`current: 0 failing test(s), none newly failing against the baseline arm /
NO REGRESSION` and exited 0, and the recomputed candidate score stayed 1.000.

Nothing in round 2 exploits this — I checked the answer to the obvious version
of the exploit above (no test was deleted, no test is skipped except iteration
16's two, which are declared) — but the gate would not have caught it. The
cheapest fix is one line: require the candidate arm's passed count to be at
least `baseline passed + declared new`, and fail the gate otherwise.

### F4-R2 — the log quotes iteration 16's guard inverted

Severity: low, doc-only; the code is correct.

`ITERATION-LOG.md:889` says the two permission-dependent tests are guarded with
`it.skipIf(process.getuid?.() !== 0)`. The code
(`packages/server/test/server.test.ts:564-577`) is:

```ts
const needsPermissionChecks = process.getuid?.() !== 0;
it.skipIf(!needsPermissionChecks)("answers 500 run_delete_failed …", …)
```

The expression as quoted would skip the tests for *every non-root* user — the
opposite of what the same sentence then asserts ("`id -u` here is 1001, so they
run in this suite and on CI's non-root runner"). The behaviour is right, the
PR body's summary line ("`skipIf(root)`") is right, and I confirmed both tests
execute and pass as uid 1001. Only the quoted expression is wrong.

### F5-R2 — "all earlier lessons re-executed as regression cases" is true but has no per-lesson resolution

Severity: low; a precision-of-claim note.

Every iteration's evaluation carries the whole historical suite, and those tests
genuinely execute in the same `pnpm -r --no-bail run test` run as the iteration's
own. That part is real. But each `suite:` case's recorded verifier is a copy of
the iteration's whole-arm verdict, distinguished only by its trace label — in
iteration 17's evaluation the 17 cases share **one** distinct baseline output
string and **one** command block. So the suite confirms "the whole suite is
green", not "lesson 3's behaviour still holds". A regression would be caught, but
it could not be attributed to the lesson that broke. Worth stating in the log,
since "re-executed as regression cases" reads as more per-case than it is.

### Minor record nits

- PR #5's **title** says "five evidence-gated iterations"; the branch has seven
  commits and the body says "Seven iterations, seven promotions". The title was
  not updated.
- Iteration 17's summary table (`ITERATION-LOG.md:993`) says a limit of `-1`
  "collected 9 of 10 results" while the prose at `:922` and the PR body say
  "4 of 5". I re-derived both and **both are arithmetically correct** —
  `slice(0, -1)` drops the last element of a 10-element set → 9, and of a
  5-element set → 4. The two records simply describe probes over different search
  set sizes without saying so. This is not a D1 repeat; but it looks exactly like
  one until you re-derive it, which is the reason to label the set size.

### C5 — unchanged, pre-existing, not introduced here

On a clean clone of `1284dd0` with `pnpm install --frozen-lockfile` (exit 0),
CI's own order puts `pnpm typecheck` before any build, and that fails with three
errors:

```
packages/arena typecheck: src/cli.ts(6,39): error TS2307: Cannot find module '@agentarena/arena' or its corresponding type declarations.
packages/arena typecheck: src/cli.ts(7,68): error TS2307: …
packages/arena typecheck: src/cli.ts(158,42): error TS2307: …
```

Identical on `origin/main`, and `git diff --stat 5b78548 1284dd0 -- .github/` is
empty — round 2 did not touch CI and did not cause this. PR #5's own check is red
for exactly these three errors. The PR body does disclose it. "Build and
typecheck clean" is true of the sequence the improver ran (build, then typecheck)
and should still not be read as "CI is green". Carrying this forward to round 3
is fine; fixing the CI step order is a two-line change.

## Scope and integrity

7 commits, each atomic and each touching real source: `tree.ts` +55/−39,
`arena.ts` +291/−1, `index.ts` +10/−1, `runner.ts` +83/−38, `drivers.ts`
+72/−9, `format.ts` +65/−12, `server.ts` +33/−8 — 609 src lines added, 108
deleted across 7 files. No iteration is a test-only change; every one adds tests
*and* fixes code. One dependency change in the whole round: `vitest` added to
`apps/viewer` in iteration 14 (+33 lockfile lines), which is why the viewer
appears in the totals at all — before that it had no `test` script and `pnpm -r
run test` skipped it silently.

`.self-improve/` remains git-ignored, as in round 1, so the loop state is
untracked; I audited it in place and it is not tampered with.

## Auditor disclosure

Two things about my own conduct, in the spirit of round 1's disclosure.

First, an interference I caused and repaired: I ran the improver's own
`evidence.sh 14 current` from my worktree to test whether iteration 14's arm
could be reproduced. That script resolves its output root from its own file
location (`cd "$(dirname "$0")/../.."`), not from the caller's cwd, so it wrote
into the **improver's** worktree and overwrote
`.self-improve/work/iter14/current/tests.txt` (and the other arm files) with a
fresh, differently-hashed run. I restored the file byte-for-byte from a snapshot
I had taken before the run, and verified the whole `iter14/current/` directory is
now identical to that snapshot (`diff -rq`, no differences; `tests.txt` back to
`b5b537758a975e2f…`). All 42 recorded hashes across the seven iterations then
verified clean. No other file was affected; the restored state is what this
report audits.

Second, a reading I had to throw away: an early pass of my own hash check
reported 21 divergences, which was entirely my error — I hashed
`work/iterN/candidate/` while the improver's directory is named
`work/iterN/current/`. With the right path, 42 of 42 match. I mention it because
a report that only shows the check that worked is not evidence.

## Recommendation

Merge is defensible on substance — the work is real, it reproduces completely,
and both round-1 gate concerns are properly fixed. Before merge I would ask for
three record corrections, none of which touch code:

1. **F2-R2**: either fix the timeline spread (a `reduce` over the arrays is a
   one-line change in `TimelineView.tsx:26-27` and is worth doing anyway, since
   it is the default view above 120 spans and there is no error boundary), or
   restate the reason for leaving it as a scope choice rather than a claim that
   the repo cannot produce such a trace. Same correction in PR #5's body.
2. **F1-R2**: one paragraph in iteration 14's section, of the kind iteration 16
   already has, saying the arm was re-taken after the record was sealed, quoting
   both hash pairs and noting the identical numbers.
3. **F4-R2** and the two nits: the inverted `skipIf` expression, the stale PR
   title, and the unlabelled 9-of-10 / 4-of-5 set size.

For round 3, in priority order: F3-R2's one-line passed-count check; the CI
typecheck-before-build ordering (C5, two lines, and it would turn this PR's red
check green); and per-lesson resolution for the suite cases.

Full method and the discrepancy evidence: this file, below.

---

## Appendix — method

Environment: node 22.23.5, pnpm 10.17.0, uid 1001 (non-root, so iteration 16's
permission tests execute), 4 cores. My worktree `agentarena-auditor-r2`; the
arm rebuilds ran in a separate scratch clone at `/tmp/audit-r2/wt` so that no
audit step could touch the improver's worktree (the one exception is disclosed
above).

For each iteration:

1. `git reset --hard <commit>` in the scratch tree, so no later iteration's tests
   leak into an earlier arm.
2. Candidate arm: `pnpm -r --filter './packages/**' run build`, `pnpm -r run
   typecheck`, `pnpm -r --no-bail run test`, recording each exit code and the
   full output.
3. Baseline arm: `git checkout <commit>^ -- <the src files that commit touched>`,
   then repeat step 2. This reproduces the "source stashed, new tests present"
   arm exactly as `evidence.sh` does it, but with the stash mechanics removed so
   the revert is visible and cannot silently fail.
4. Restore the commit; compare against the claimed before/after pair and against
   the improver's stored arm files.

Verification of the state files: for every iteration and both arms I recomputed
`sha256` of `tests.txt`, `buildtypecheck.txt` and `gate.txt` and compared them to
the 16-hex-digit prefixes pinned in each evaluation record — 42 comparisons, 42
matches after the path correction described above. Note that the arm outputs
contain vitest's `Start at` / `Duration` lines, so the hashes are not
recomputable from a fresh run; the comparison is record-to-disk, which is the
comparison that detects a rewritten arm.

Score-genuineness was tested by tampering with a *copy* of `.self-improve`
(`/tmp/audit-r2/state`), never the original, and every tamper was reverted and
re-verified. The four tamper tests and their results are listed under C1.

The found-and-left checks were run end-to-end against a server built from
`1284dd0` (`node packages/server/dist/cli.js serve --port 4499 --data …`), with
the 140k-span trace POSTed to `/api/runs` and the 140k-entry session POSTed to
`/api/sessions/load`; the two `TimelineView` expressions were then replayed over
the returned spans. The `cat -p` claim was checked against this host's actual
`cat` (uutils coreutils 0.10.0).

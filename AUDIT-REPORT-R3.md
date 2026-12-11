# Fairness audit — `agentarena/self-improve-3` (PR #7)

Auditor: independent read-only auditor, separate worktree
(`agentarena-auditor-r3`), no communication with the improver.
Audited branch `agentarena/self-improve-3` at `871766d`, base `agentarena/self-improve-2`
@ `e4e1f30` (the round-2 audited head). Iterations `bfb362d` (19) and `02b3465` (20).
Audit PR references the improver's PR #7
(https://github.com/haojun-mah/agentarena/pull/7).

## Overall verdict

**PASS WITH CONCERNS.**

Both iterations are real work, both defects are real defects, and both fixes work. I
reproduced, on my own machine, from the pushed commits, on trees I built myself:

- the head suite at `871766d`: **210 passed / 0 failed**, `exit 0`, split
  schema 68 / arena 34 / pi-trace 33 / viewer 27 / server 48 — exactly as claimed;
- the base suite at `e4e1f30` with packages built: **187 passed / 0 failed** — the
  round-2 head does have 187 tests, so the "186 vs 187" reconciliation is arithmetically
  correct;
- with `packages/*/dist` removed, the base suite reports **183** (schema 57, arena 34,
  pi-trace 33, viewer 18, server 41): the viewer's timeline file fails to collect
  because `@agentarena/viewer` cannot resolve `@agentarena/schema`. The log's stated
  reason for the 183 figure is precisely right, including *which* package drops;
- **iteration 19's crash**: `big140k` (140,000 spans, 30.8 MB) against a viewer built
  from `e4e1f30` reaches `Inspector.targetCrashed` on my host too, and the CDP
  connection then times out — `{"drawnRows":null,"peakNodes":0,"crashed":"crashed"}`;
- **iteration 19's fix**: the same trace against a viewer built from `871766d` opens with
  **34 rows**, `scrollHeight 3,360,040` and `spacerPx 3,360,000` (= 140,000 × 24) on
  `.timeline-scroll`, at **946 ms** on my own probe and **861 / 930 ms** on the round's
  probe — the claimed 930 ms reproduces to within 2%, and the row count exactly;
- **iteration 20's defect**: a run file with spans but no `totals` against a server
  built from `e4e1f30` blanks the viewer — `bodyTextLen 0`, `sidebarRows 0`,
  `htmlBytes 578`, `TypeError: Cannot read properties of undefined (reading
  'durationMs')`. One bad file took down all four runs in the sidebar, not just its own;
- **iteration 20's fix**: the same data dir against `871766d` renders fine
  (`bodyTextLen 67,734`, 39 rows, no console errors), the bad run is **served** with
  `repairs: [startedAt, endedAt, source, totals]`, and its file on disk is byte-identical
  before and after (`md5 cd73ea2d…`), so "never rewrites the file" holds.

Every arm file's sha256 matches the corresponding value in the sealed evaluation record
for both iterations — 20 of 20 digests, no exceptions. Scores are computed, not
hardcoded: I flipped `iter19/current/tests.exit` to `1` on a copy and re-ran
`loopctl.py results 19`, and the candidate's score dropped **1.0 → 0.667** with
`tests-pass: false`. The gate's tamper detection also works: lowering a candidate's
passed count, deleting a passing test line, and marking one test skipped each flip the
gate to `exit 1 REGRESSION` on the candidate arm while baseline stays clean.

The concerns are all about **measurement reporting**, not about whether the
improvements are real. The one that matters most: **the three pre-fix DOM cells in
PR #7 and `ITERATION-LOG.md` cannot all describe the same monotone quantity.** The 10k
cell reproduces to within 0.06%, each individual cell is a plausible reading of the
counter the round actually used, and the post-fix figures are sound — but the three
cells imply a per-span node cost that falls from 26.6 to 35.4 to 8.07 while ground truth
shows it is flat at ~14.1 elements per span. One of the three is not what the table says
it is.

I also checked and **cleared** two things I initially suspected: the 105 ms → 20 ms
scroll-frame comparison (it holds at both ends under matched settle conditions), and the
53,176 figure (it is inside the range that this counter really produces for that page).
Those two are recorded below as cleared rather than as concerns, because publishing them
would have repeated the error I am auditing.

| Axis | Verdict |
| --- | --- |
| Clarity of claims | Pass — specific, falsifiable, file-anchored |
| Fail-before / pass-after, iteration 19 | Pass — crash and fix both reproduce |
| Fail-before / pass-after, iteration 20 | Pass — blank viewer and fix both reproduce |
| State files vs evaluation records | Pass — 20/20 digests match |
| Scores computed, not hardcoded | Pass — tamper moves the score |
| No assertion deleted or weakened | Pass — one rewrite, no weakening |
| 210-pass split | Pass — reproduces exactly |
| Pre-fix figures labelled by source (probe vs suite) | Pass — as claimed |
| **Pre-fix DOM cells mutually consistent** | **Partial** — see F1-R3 |
| Scroll-frame before/after comparison | **Cleared** — F2-R3 retracted |
| "1,299 DOM nodes" wording | Minor — F3-R3 |
| Found-and-left "reproduced" claims | Pass — both reproduce (F4-R3 is about the *reason*, not the claim) |

## What I independently reproduced

### Both iterations, rebuilt from scratch

I built each tree myself (`pnpm -r --filter './packages/**' run build` plus
`pnpm --filter @agentarena/viewer build`), served the viewer from `packages/server`
against data dirs I created, and drove a real Chromium 1255 over CDP with my own probe
scripts. Nothing here comes from the improver's `.self-improve/` state.

| Claim | Result |
| --- | --- |
| `big140k` crashes the `e4e1f30` viewer | **Reproduced** — `crashed`, then `cdp-timeout` |
| `big140k` opens in ~930 ms / 34 rows on `871766d` | **Reproduced** — 946 / 861 / 930 ms across three runs, 34 rows every time |
| The 140k spacer describes the whole list | **Reproduced** — `spacerPx 3,360,000` = 140,000 × 24 |
| A totals-less run blanks the `e4e1f30` viewer | **Reproduced** — 0 bytes of text, `durationMs` TypeError |
| The `871766d` server serves that run instead | **Reproduced** — `HTTP 200` + 4 named repairs |
| The file on disk is not rewritten | **Reproduced** — md5 unchanged |
| Head suite 210/0 with the stated split | **Reproduced** — exact match, exit 0 |
| Base suite 187/0 with packages built | **Reproduced** — exact match |
| Base suite 183 without packages built | **Reproduced** — exact match, and the stated cause is right |
| 17 witnesses declared, 18 tests written | **Confirmed** — 18 `it(` blocks, 17 ids; all 17 fail at baseline, the 18th fails at neither arm |
| Gate catches a lowered passed count / deleted line / skip | **Confirmed** — all three flip to REGRESSION |
| Scores computed, not constants | **Confirmed** — tampered `tests.exit` moves 1.0 → 0.667 |

### No assertion deleted or weakened

The whole `e4e1f30..871766d` diff touches tests in three files. Exactly **one** assertion
is removed: `timeline.test.tsx`'s `expect(html.split("timeline-row").length - 1).toBe(1_500)`.

That assertion is not weakened, it is **replaced by a strictly stronger one**. The old
test pinned "one row per span" at 1,500 spans, which is the defect. The new test pins
three things instead:

```
expect(drawn.length).toBeGreaterThan(0);
expect(drawn.length).toBeLessThan(1_500);
expect(drawn).toEqual(expected.slice(0, drawn.length));
expect(html).toContain(`height:${1_500 * TIMELINE_ROW_HEIGHT}px`);
```

and `expected` is computed from `flattenForest(buildForest(trace.spans))`, i.e. a real
depth-first order, not a hand-written list. The replacement is a stronger witness: the
old test would pass on a component that drew the *last* 1,500 rows in reverse order; the
new one cannot.

No `it.only`, `describe.only`, `it.skip`, `it.todo`, no `timeout` relaxation, no
`vitest.config` change, no `tsconfig` change. `git diff --numstat` shows **0 files** under
`tsconfig*`/`vitest*`/`package.json`/`pnpm-lock.yaml`. Test lines: 420 added, 5 deleted —
the 5 being that one rewrite plus its comment block.

One detail worth recording as good practice: the new windowing tests import
`../src/lib/window.js` **inside the test body** via an async helper, with a comment
explaining exactly why (`a top-level import of a missing module fails while the file is
being collected — reported as FAIL … with no test name, which is invisible to the
failing-test diff`). That is why all six iteration-19 witnesses fail *by name* on the
baseline arm instead of collapsing the file. It is the correct workaround for a real
limitation of the gate, and it is documented at the site.

### The 210-pass split

Confirmed by running it: schema 68, arena 34, pi-trace 33, viewer 27, server 48, sum 210.
Base: 57 / 34 / 33 / 22 / 41, sum 187. Deltas: schema +11, viewer +5, server +7 = +23.
Iteration 19 added 6 witnesses but *replaced* one existing test, so viewer goes 22 → 27
(+5 net, 6 new). Iteration 20 added 18 (`schema +11`, `server +7`), of which 17 are
declared. 187 + 5 + 18 = 210. The arithmetic in the PR body is right, and the 186 figure
is a property of the iteration-19 baseline arm (187 − 1 rewritten = 186 passed), not an
error.

### Found-and-left claims

**F2-R2's `cat -p` claim reproduces.** I imported the real driver and ran it with
`command: "cat"`:

```
THREW: "cat failed: error: unexpected argument '-p' found\n\n  tip: to pass '-p' as a value, use '-- -p'\n\nUsage: cat [OPTION]... [FILE]..."
```

The message is exactly what the record quotes. Round 2's lesson (claim it reproduced, not
asserted) was applied: the record carries the attempt, and the claim is true.

**The pre-existing `packages/arena` TS2307 errors reproduce and are genuinely
pre-existing.** With `packages/arena/dist` removed, `tsc -p
packages/arena/tsconfig.typecheck.json` at **`e4e1f30`** emits the same three
`src/cli.ts(6,39)`, `(7,68)`, `(158,42)` errors. They come from
`tsconfig.typecheck.json` overriding `paths` for `@agentarena/schema` only, so
`@agentarena/arena` resolves through `node_modules` to `dist/index.d.ts`, which a fresh
checkout does not have. CI runs `pnpm typecheck` **before** `pnpm build`, so every CI run
on this repo is red at that step — including all of round 2 (`e4e1f30`, `05f049e7`) and
round 1. Round 3 does not introduce or mask it; this branch is red at the same step for
the same reason.

## Concerns

### F1-R3 — one of the three pre-fix DOM cells cannot be what the table says it is

Severity: moderate. The pre-fix table is the load-bearing evidence for iteration 19's
severity and it appears verbatim in PR #7 and `ITERATION-LOG.md`. The cells are not
mutually consistent, and I can show that with ground truth rather than with a
counter-vs-counter argument.

| trace | spans | DOM nodes | heap | rows painted | worst scroll frame |
| --- | --- | --- | --- | --- | --- |
| ctl2k | 2,000 | 53,176 | 18 MB | 248 ms | 20 ms |
| ctl10k | 10,000 | 354,113 | 96 MB | 1,203 ms | **105 ms** |
| big140k | 140,000 | **1,130,015** | **398 MB** | never — crashed | — |

**What is right.** The 10k cell reproduces: I measured **353,894** against the table's
354,113 — 0.06% apart, on a base build, with the same counter (`Performance.getMetrics`
`Nodes`). The crash reproduces. The 105 ms scroll figure reproduces (see F2-R3, which I
retract). The heap column reproduces in order of magnitude (I measured 93–201 MB at 10k
against the table's 96 MB). So this is not a fabricated table.

**What does not work: the three node cells imply a per-span cost that ground truth
contradicts.** Counting actual elements on the base build with a clean data dir:

| trace | real elements | real all-nodes (elements+text) | rows | elements/span |
| --- | --- | --- | --- | --- |
| ctl2k | **28,357** | 32,597 | 2,000 | **14.18** |
| ctl5k | **70,357** | 80,597 | 5,000 | 14.07 |
| ctl10k | **140,357** | 160,597 | 10,000 | **14.04** |

The real per-span cost is **flat at ~14.1 elements / ~16.1 nodes per span**, exactly as
one row of 13 elements plus text predicts. It does not grow with trace size. But the
table's own three cells divided by their span counts give:

```
 53,176 /   2,000 = 26.59
354,113 /  10,000 = 35.41
1130015 / 140,000 =  8.07
```

Three different per-span costs — 26.6, 35.4, 8.07 — for a quantity that is
identically ~14.1 per span on the page. Any two of these can be a real reading of a
noisy counter; all three cannot describe the same linear structure. The 140k cell is the
one I can rule out most firmly: `/tmp/r3-140knodes.mjs` on the base build reaches
`crashed` before any settled count, and `browser-scale.mjs`'s own field is named
`peakNodes`, i.e. it is the highest sample taken *before* the renderer died — a peak, not
a steady state. Comparing a pre-crash peak against two settled counts is not a like-for-
like column.

**Second, independent problem: the counter itself is GC-dependent, not a DOM count.**
CDP `Nodes` is not `document.getElementsByTagName("*").length` — on the same base ctl10k
page I read **140,357 elements** and **353,894 `Nodes`**, a factor of 2.2. And the same
counter on the *same page* drifts with GC: four consecutive head-build traces, each
rendering exactly **843 elements / 34 rows**, read `Nodes` as **1,250**, **2,827**,
**1,214**, **2,448** — a 2.3× spread for identical DOM. On base ctl2k I read `Nodes` as
**32,551** at end-of-run and **160,552** as peak in the same run — a 4.9× spread. So the
ctl2k cell `53,176` is *inside* the range this counter produces for that page; it is not
impossible. It is simply not a DOM node count, and it is not comparable with a settled
reading of the same counter at a different moment.

**Consequence for the round.** The defect and the fix are real and reproduced. The table
is not usable as a comparison: it mixes a pre-crash peak with settled samples (140k), it
reports a GC-dependent counter as "DOM nodes", and its three cells imply a per-span cost
that my ground-truth element counts show is wrong by up to 2.5×. The honest version needs
one named counter, one settle condition, and element counts for the settled cases — the
ratio "14 elements per row, ~1.13M rows' worth of nodes pre-fix at 140k spans, tab dies"
carries the same argument and is true.

**Cleared: 53,176 is not fabricated.** I initially wrote that no single counter could
produce it. My later measurements on the same base ctl2k page produced `Nodes` readings
from 32,551 to 160,552, so 53,176 is an ordinary sample from this counter. I record the
correction because the original claim was stronger than my evidence.

### F2-R3 — retracted: the 105 ms → 20 ms scroll-frame comparison is sound

I suspected the 105 → 20 ms comparison was cold-versus-warm, because on the 140k trace the
first scroll after mount costs one ~197 ms frame while the settled frames are 16–19 ms. I
measured the actual ctl10k pair on both builds, at both settle conditions, and the
suspicion does not hold:

| build | settle | frames (ms) | worst | median |
| --- | --- | --- | --- | --- |
| `e4e1f30` ctl10k | 0 s | 1, 57, 58, 56, 57, 88, 55, 55 | **88** | 57 |
| `e4e1f30` ctl10k | 3 s | 1, 96, 57, 59, 59, 59, 55, 56 | **96** | 59 |
| `871766d` ctl10k | 0 s | 13, 22, 16, 17, 17, 17, 16, 17 | **22** | 17 |
| `871766d` ctl10k | 3 s | 1, 12, 17, 17, 17, 16, 17, 16 | **17** | 17 |

The fixed ctl10k page is fast *unsettled as well as settled* (22 ms vs 17 ms), while the
base page is slow at both (88 ms vs 96 ms). The published "105 → 20 ms" slightly
understates the fixed figure and slightly overstates the base one, but the comparison is
between two genuine measurements of the same thing and the win is real and large
(~57 ms median → 17 ms median, a 3.3× improvement sustained across every scroll step).
The 140k first-frame hitch I saw is a property of a 140k-row list mounting, not of the
10k pair being compared. **Retracted; not a concern.**

### F3-R3 — "1,299 DOM nodes" is a GC-dependent CDP counter, not a DOM count

Minor, but it is the number PR #7 leads with, so it should be named correctly. The
after-figure comes from `browser-scale.mjs`, which reads CDP `Performance.getMetrics`
`Nodes`. That metric is not the DOM: on the fixed 140k trace I read **1,214 `Nodes`** with
**843 elements** and **1,158 total nodes** (elements + text), and the same metric drifts
2.3× between identical pages depending on when GC last ran (843-element pages reading
1,214 / 1,250 / 2,448 / 2,827).

So "1,299 DOM nodes" is really "≈1,250 CDP nodes, i.e. ≈843 elements". The improvement it
describes is enormous and unambiguous — 140,000 rows → 34 rows, crash → 930 ms — and does
not depend on this number. Wording only: call it CDP nodes, or quote 843 elements.

### F4-R3 — the boundary is narrower than "the single place a stored trace becomes drawable"

Iteration 20's boundary is real for the shape the task names — no `totals`, `totals:
null`, partial totals, no `source` — and I confirmed those all serve correctly with named
repairs. It does **not** cover a `spans` array containing `null`:

```
readableTrace({ id:"x", name:"x", spans:[null], startedAt:1, endedAt:2 })
  -> THREW: Cannot read properties of null (reading 'start')
```

`packages/schema/src/tree.ts:37` casts `source.spans` to `Span[]` and then reads
`span.start`/`span.end` without a per-element guard. The server now catches this and
reports it in `unreadable`, so **the viewer no longer blanks** — I verified a data dir
with such a file loads fine and lists the other runs. So the *stated* defect ("one
malformed run file blanked the whole viewer") is genuinely fixed even for this shape.

What is not accurate is the PR's framing of `readableTrace` as the single boundary that
makes a stored trace drawable: for this shape it throws, and the trace becomes
unopenable (500) rather than drawable. Both PR #7 and the log present the boundary as
general ("survives the three shapes a broken file takes: null, array, string" is a test
name, and none of the three is a null *element*). Not a hole in the viewer's stability;
a gap between what the boundary is claimed to guarantee and what it guarantees.

### F5-R3 — the 186 / 187 / 183 reconciliation is correct, but it is spread over three places

**The arithmetic is correct.** I re-derived it from the arm files and from running the
base tree myself:

- `e4e1f30` with packages built: **187** tests (57 + 34 + 33 + 22 + 41), all passing.
- The iteration-19 baseline arm carries the six new witnesses, one of which *replaces* the
  now-obsolete `draws one row per span…` assertion. So that arm has 187 − 1 + 6 = **192**
  tests, of which 6 fail: **186 passed / 6 failed**. Matches the arm file exactly.
- The current arm has 187 − 1 + 6 = 192, 0 failing: **192 passed**. Matches.
- `e4e1f30` **without** built packages: **183** (viewer drops 22 → 18), because
  `apps/viewer/test/timeline.test.tsx` fails to collect when `@agentarena/schema` has no
  `dist`. Matches, including which package drops.
- Head `871766d`: 187 + 5 + 18 = **210** (viewer +5 net, schema +11, server +7). Matches.

So there is no error to correct — but the record states this in prose across three places
(PR body, the 183 paragraph, and commit `871766d` whose only purpose is to explain the
number), and a reader has to reconstruct it. One four-row table would make the round's
most-asked question answerable at a glance. Clarity only.

### Minor record nits

- PR #7's body says the after-figure is "1,299 DOM nodes, 122 MB heap, 69 KB of markup".
  My run: 1,214 CDP nodes, 115–135 MB heap, 60,593 bytes of markup. All in the same
  family; none matches exactly, and none is presented as a range.
- `ITERATION-LOG.md:1162` quotes the 17 ms worst frame as a bare number. It holds (I
  measured 17 ms settled and 19 ms unsettled on that trace), but the figure is a single
  best-case frame on a list that still costs ~193–197 ms on its first scroll after mount.
  Naming both would be more informative than either alone.
- Iteration 19's trace says the probe "could not see any run because a trace lacking
  `totals` … crashed the whole viewer on load; removed that run from `/tmp/arenadata/runs`
  to unblock measurement". That is an **undisclosed modification of the measurement data
  dir** between the before and after runs. The file was restored later
  (`/tmp/arenadata/runs/nototals.json` exists, mtime 07:58, after the 07:51 dir listing),
  and the removal is disclosed in the trace — but the two probe runs' data dirs are not
  identical, and the record does not say how they differ beyond that one file.
- The `--numstat` shows `.probe/` grew by 988 lines across seven scripts in this round.
  Probe scripts are how these figures were produced, and they are the evidence for F1-R3;
  they are checked in, which is good, but the record does not name which script produced
  which table cell, nor whether the cell is `getElementsByTagName` or CDP `Nodes`. That
  is what made this audit's F1-R3 necessary.

## Status of round 2's concerns

| Round-2 concern | Status |
| --- | --- |
| F1-R2 — arm files rewritten after the sealed record, undisclosed | **Fixed in practice.** All 20 arm-file digests in both iterations match their sealed evaluation records; the round-3 sequences are disclosed in `ITERATION-LOG.md` where a test was resized. |
| F2-R2 — a "found and left" defect justified with a false claim | **Fixed.** Both found-and-left items carry an executed attempt and both reproduce; the `cat -p` claim is exactly true on my host and the CI TS2307 claim is exactly true at `e4e1f30`. |
| F3-R2 — the regression gate cannot see a test that disappears | **Fixed.** The gate now compares total test counts across arms; I verified it flips to REGRESSION when I lower a candidate's passed count, delete a passing line, or mark one skipped. |
| F4-R2 — the log quotes a guard inverted | Not re-checked this round (outside round 3's diff). |
| F5-R2 — "all earlier lessons re-executed" has no per-lesson resolution | Unchanged; round 3 inherits it. Not a round-3 regression. |

## Scope and integrity

- Read-only. I did not modify the improver's worktree, the branch under audit, or any
  file in `agentarena-improver-r3/.self-improve`. All tamper experiments ran on **copies**
  in `/tmp/r3-tamper/` and `/tmp/r3-sc/`.
- Every measurement in this report comes from a tree I built from the pushed commits and
  a data dir I created, served by `packages/server` on a port of my choosing, driven by
  my own CDP scripts in `/tmp/r3-*.mjs`. The improver's `.probe/` scripts were read for
  instrumentation identity, never executed against their own state.
- Where I could not reproduce a figure I say so and give what I measured instead. I did
  not adjust any figure to match the claim.
- The head suite, the base suite, and the base suite without built packages were each run
  once, in full, on this host; the per-package splits matched to the test.

## Auditor disclosure

Three limits on this audit:

1. **Host-dependent numbers.** The crash and the 930 ms open both reproduce, but frame
   timings on a 7.7 GB shared host are noisy — the same settled 8-frame scroll gave
   worst frames of 19 ms and 27 ms in two runs. I treated differences under ~30% as
   noise and report exact readings rather than a single "the" number. The retracted
   cold-versus-warm finding is the clearest case: it looked like a 10× effect on the 140k
   trace and vanished when I measured the 10k pair that the claim is actually about.
2. **Two probe runs I could not complete.** The 140k pre-fix settlement measurement
   always ends in renderer death — that is the finding, not a failure — so the pre-fix
   140k node count can only ever be a peak. I did not attempt to reproduce the
   server-side-render figures (194 ms / 1,042 ms / 17.7 s and 1.1 / 11.1 / 155 MB), which
   are a separate claim from the browser table and are not load-bearing for the fix.
3. **I retracted two of my own findings after re-measuring.** My first draft argued the
   pre-fix DOM cells came from two different counters (retracted: 53,176 is a plausible
   reading of the one counter) and that the 105 → 20 ms comparison was cold-versus-warm
   (retracted: measured 88/96 ms vs 22/17 ms under matched conditions). Both retractions
   are in the report at the point where the claim would have stood, because an audit that
   publishes its own overstatements has no standing to complain about anyone else's.

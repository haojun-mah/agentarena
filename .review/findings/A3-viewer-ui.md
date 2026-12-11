# A3 — viewer UI review of PR#9 (`3622ae0`, "viewer: a turns view")

Surface: `apps/viewer/src/components/TurnsView.tsx` (new, 134 lines), its wiring (`App.tsx:54`,
`TopBar.tsx:64`, `lib/api.ts:95`, `styles.css:962-979`), and the projection it consumes
(`packages/schema/src/turns.ts`, new). `main` is an ancestor; +616/−2 over 8 files.

Verdict: projection well-tested, CSS token-clean, but the view renders **nothing** for the traces this
repo actually produces and pays an O(n²) cost per trace load.

## MUST-FIX

**M1. Every Arena-native trace renders a blank canvas behind a "0 turns" strip.**
`packages/schema/src/turns.ts:222` (`if (!current) continue;`) drops rows preceding the first `turn`
row, and a `turn` row requires `isUserMessage` — `turns.ts:253` (`USER_ROLES.has(role)`) against
`USER_ROLES = new Set(["user"])` (`turns.ts:53`). The Arena runner never sets `role`:
`packages/arena/src/runner.ts:160` attaches only
`attributes: { arenaNodeId: node.id, arenaNodeKind: node.kind }`, and its `input` node becomes
`kind: "message"` (`runner.ts:323-325`) with no role. Probed on a realistic four-node Arena trace
(agent → plan llm → search retrieval → output llm): 2 rows, `groups: 0`, 0 rendered. Since
`rows.length === 2`, the empty state at `TurnsView.tsx:45` never fires; the user sees
`0 turns · 2 steps · 0 tools` (`TurnsView.tsx:65`) above a blank pane, and the explainer is
unreachable. Triggered by any arena run in the Runs list.

**M2. `maxChainDepth` is quadratic and runs unconditionally on every trace open.**
`packages/schema/src/turns.ts:234-249` walks `parentId` to the root for *every* span with a fresh
`Set` each, yet `TurnsView.tsx:35` runs it in `useMemo` although its value only feeds a note gated on
`chain > 8` (`TurnsView.tsx:68`) — paid in full for a string usually hidden. Measured (node
strip-types, /tmp/a3): 600 spans → 113 ms, 1,206 → 195 ms, 2,000 → 886 ms, 4,000 → 4,334 ms,
8,000 → 24,096 ms. `RUST-FEASIBILITY.md:360` records real sessions at deepest chain **1,206** across
33/33 sessions — ~200 ms of main-thread block per open. Fix: one-pass memoised depth
(depth(child) = depth(parent)+1), or move it off the render path.

## SHOULD-FIX

**S1. The newest turn is expanded by default and renders every child row, unwindowed.**
`TurnsView.tsx:39-44` seeds `collapsed` from `groups.slice(0, -1)` — the last group is always open —
and `TurnsView.tsx:98-130` maps all its rows into JSX: one user prompt + 20k spans is a single group
of 19,997 children, all rendered (probe: `{"spans":20000,"turns":1,"lastGroupRows":19997}`).
`buildTurnRows` is linear (140,001 spans → 154 ms); the cost is pure DOM.
Not a regression — `TimelineView.tsx` also maps every row on this head (windowing lives only on the
unmerged `agentarena/self-improve-3` branch) — but #9 adds a second unbounded renderer whose
default-open group is the worst one.

**S2. `.turns-summary` is 10px at 3.28:1.** `styles.css:974` (`color: var(--text-faint)`) at
`font-size: 10px` (`styles.css:973`). WCAG luminance: `--text-faint #5c6875` on `--bg-panel #0f1318`
= **3.28:1**, under AA 4.5:1; `--text-dim #8b98a6` gives 6.34:1. The token is the upstream cause but
#9 is first to use it for a line the user must read.

**S3. Turn rows fail AA once hovered or selected.** `TurnsView.tsx:76` sets
`--node-kind: KIND_COLOR.message` (`#6b7d92`): 4.61:1 on `--bg #0b0d10`, but 4.41:1 on
`.tree-row:hover` and 4.14:1 on `.selected`; `#8b98a6` gives 6.62/6.34.

## NICE-TO-HAVE

**N1. `▶`/`▼` caret** — `TurnsView.tsx:89` (U+25B6): text glyph as icon, and the toggle is a bare
`<span onClick>` (`TurnsView.tsx:82-91`) with no `role="button"`, `aria-expanded`, name, or keyboard
path. Identical to `TreeView.tsx:111` — #9 copies idiom — but the view is new.

**N2. `·` meta string** — `TurnsView.tsx:64-67` packs five metrics into one text node, matching
`DetailPanel.tsx:120`. Low value.

**N3. Running spans print `0ms` unflagged** — `end: null` / `status: "running"` projects to
`{durationMs: 0, ok: true}`, shown as `0ms` at `TurnsView.tsx:128`; no live affordance.

## Verified passes (no issue found)

- Added CSS (`styles.css:962-979`) uses tokens only — no colour literal, no magic size.
- Empty trace, 0-step turn, orphan tools, parent cycle: covered by
  `packages/schema/test/turns.test.ts`.
- `aria-*`/`role`/`tabIndex`/`onKeyDown` absent from all of `apps/viewer/src`, so N1 is repo-wide.
- `pnpm` could not run (no `vitest`); verified via `node --experimental-strip-types` probes in /tmp/a3.

## Sloplint triage table

Baseline reproduced exactly: `{"fails":20,"reflex":39,"warns":2,"files":2}`. Paths under
`apps/viewer/src/`.

| gate | file:line | introduced by #9? | severity | note |
|---|---|---|---|---|
| 30a | `TurnsView.tsx:89` | yes | NICE-TO-HAVE | `▶` as icon; same as `TreeView.tsx:111` (N1) |
| 63 | `TurnsView.tsx:64` | yes | NICE-TO-HAVE | middle-dot meta; matches `DetailPanel.tsx:120` (N2) |
| 56 | `styles.css:964` | yes | **not a defect** | two sticky `top:0` — views mutually exclusive |
| 40 (warn) | `styles.css:974` | yes | SHOULD-FIX | 3.28:1 at 10px — real AA failure (S2) |
| 24b (reflex) | `styles.css:968` | yes | NICE-TO-HAVE | `padding: 6px 12px` off the 4px scale |
| 48 ×8 | `styles.css:96,338,359,473,563,588,753,944` | no | out of scope | literals, none in rules #9 touches |
| 67 ×5 | `styles.css:182,375,608,661,724` | no | out of scope | uppercase tracked labels |
| 20/26a/27/34 | `styles.css:1,439,52` | no | out of scope | Hallmark stamp, `:focus-visible`, reduced-motion, overflow |

## Taste rules declined

- **Gate 48 (colour literals), 8 rows.** Every literal sits in a pre-existing rule
  (`::-webkit-scrollbar-thumb`, `.node`, `.node.selected`, `.timeline-*`, `.tree-row:hover`,
  `.block-head`, `.react-flow__controls`); #9 adds zero — a token sweep, not a PR#9 change.
- **Gate 67 (uppercase tracked labels), 5 rows.** Same reason; #9's block is lowercase mono.
- **Gates 20 / 26a / 27 / 34.** Each predates this PR and is a repo-level decision (design stamp,
  focus policy, motion budget, body overflow) — noise on an 18-line diff.
- **Gate 56.** Declined as a false positive: the rule assumes co-mounted sticky headers, which the
  view switcher precludes.
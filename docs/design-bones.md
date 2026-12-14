# Bones — the viewer design contract

Status: binding for the `bones-restyle` change. Every value below is exact; do not
substitute "similar" colors, sizes, or treatments. If something here is genuinely
impossible, stop and say so in `REPORT — BLOCKERS` rather than inventing a variant.

The brief, in the owner's words: **more bones, not the blue theme.** Bones means the
structure is visible: rules, margins, indices, figures, hairlines, and type doing the
work that fills, gradients, glows, and rounded chrome were doing before.

---

## 1. Principle

The viewer is a **specimen sheet**: a printed plate of measurements. Paper, ink, one
red pencil. Nothing glows, nothing floats, nothing is rounded. Every surface is bounded
by a 1px rule or by paper alone. Hierarchy comes from **type weight, caps, rules, and
whitespace** — never from elevation, shadow, or hue.

Three rules that resolve most ambiguity:

1. **If it can be a rule, it is a rule** — not a filled panel, not a shadow.
2. **If it can be a numeral, it is a numeral** — right-aligned, tabular, mono.
3. **If it can be a label, it is a label** — 9.5px mono, uppercase, 0.14em tracking.

Forbidden everywhere: `border-radius` ≠ 0 (including dots: they are squares),
`box-shadow`, gradients, `backdrop-filter`, `filter: drop-shadow`, glow on selection,
saturated blue of any kind, emoji as UI icons.

---

## 2. Palette

![light](mock-light.png) ![dark](mock-dark.png)

Two themes, one contract. **Light is the default** (`html[data-theme="light"]`, no
attribute); **dark is `html[data-theme="dark"]`**. Both are defined by the same token
names in the same order, so a component never knows which theme is on. Every value below
is the *only* legal color for its role in that theme.

Mode is set once in `index.html` on `<html data-theme="light">`, toggled by a single
button in the masthead that flips the attribute and writes `localStorage.arena.theme`.
Nothing else in the app may branch on theme: a component that needs a different colour
uses a token, never a media query or a conditional class.

### 2.1 Grounds and ink

| Token | Light | Dark | Role |
| :--- | :--- | :--- | :--- |
| `--paper` | `#f7f4ee` | `#131109` | page ground, plate interiors |
| `--paper-sunk` | `#efeae0` | `#0d0c07` | canvas ground, rail ground, sunken wells |
| `--paper-plate` | `#fbf9f5` | `#1a1710` | raised plate (graph node, turn row, detail block) |
| `--paper-tint` | `#f2ede3` | `#221e14` | selected row / hovered row ground |
| `--ink` | `#2a2622` | `#ebe3d3` | primary text, plate rules on emphasis |
| `--ink-dim` | `#6a6259` | `#a89d89` | secondary text, values |
| `--ink-faint` | `#9a9086` | `#857c6c` | tertiary text, inactive labels |
| `--rule` | `#d8d0c2` | `#2c281e` | hairline structure (the default border) |
| `--rule-strong` | `#b9ae9c` | `#413b2c` | emphasised rule: plate top edge, axis, table header |
| `--accent` | `#b23a2e` | `#dd6a58` | vermillion. Selection, live, error, active view. **< 5% of pixels** |
| `--accent-dim` | `#c98a80` | `#8a4a3f` | accent at rest (inactive tick, disabled accent) |

Measured contrast (WCAG 2.1) — this is the acceptance evidence for criterion 3:

| Pair | Light | Dark |
| :--- | :--- | :--- |
| `--ink` on paper / sunk / plate | 14.9 / 13.6 / 15.5 | 14.8 / 15.3 / 14.0 |
| `--ink-dim` on paper / sunk / plate | 6.5 / 6.0 / 6.8 | 7.1 / 7.3 / 6.7 |
| `--ink-faint` on paper / sunk / plate | ≥3.1 (micro-labels only, never body) | 4.6 / 4.8 / 4.3 |
| `--accent` on paper / sunk / plate | 6.0 / 5.5 / 6.3 | 5.7 / 5.9 / 5.4 |

`--ink-faint` in light is the one token below 4.5: it is legal **only** for 9.5px caps
micro-labels and tick text, never for a value a reader needs to read. Any new use of it
for text at reading size is a gate violation.

### 2.2 Kind ramps

Kind colour is a **mark**, not text: it fills a 3px bar, a 6px dot, a timeline bar, a
1px axis tick. Marks must clear the WCAG **graphics** bar (3:1 against the ground they
sit on); labels next to them stay in ink tokens. That split is what lets eleven kinds
stay distinguishable in both themes — forcing eleven hues to 4.5:1 text contrast on
light paper collapses them into one indistinguishable band.

Rules, in priority order: (1) value separation ≥5 L\* between any two kinds, because a
monochrome screenshot must still read; (2) hue is a second cue, never the only one;
(3) no hue in the 185°–265° band, in either theme;
(4) a kind keeps its family **across** themes — retrieval is verdigris in both, never clay in
one and green in the other, so the reader's learned mapping survives the toggle. Hues are grouped into four families —
**neutral** (structure: agent, custom, message, node, loop), **clay** (cognition: llm,
thinking), **verdigris** (action: tool,
retrieval, embedding), **vermilion** (fault:
error, which is the same ink as `--accent` by design).

| Token | Light | Dark | Kind | Family |
| :--- | :--- | :--- | :--- | :--- |
| `--kind-agent` | `#23211f` | `#ecebe9` | agent | neutral |
| `--kind-custom` | `#393733` | `#cbc9c4` | custom | neutral |
| `--kind-message` | `#494949` | `#aeaeae` | message | neutral |
| `--kind-node` | `#5f5b55` | `#9a958d` | node | neutral |
| `--kind-loop` | `#746f67` | `#868177` | loop | neutral |
| `--kind-llm` | `#513121` | `#dfc0b1` | llm | clay |
| `--kind-thinking` | `#a96645` | `#b97654` | thinking | clay |
| `--kind-tool` | `#354d20` | `#95c36d` | tool | verdigris |
| `--kind-retrieval` | `#436228` | `#6fa142` | retrieval | verdigris |
| `--kind-embedding` | `#527731` | `#578034` | embedding | verdigris |
| `--kind-error` | `#8e1d15` | `#e7655b` | error | vermilion |

Measured worst-case mark contrast against paper / paper-sunk / paper-plate:

| Theme | worst kind | contrast | confusable pairs (ΔL\*<5 and Δhue<35°) |
| :--- | :--- | :--- | :--- |
| light | `--kind-thinking` | 3.75 | none |
| dark | `--kind-embedding` | 3.87 | none |

Status: `--ok` = `--kind-tool`, `--warn` = `--kind-thinking`, `--err` = `--kind-error`,
`--run` = `--kind-retrieval`. (Status reuses ramp values on purpose: status is a kind of
ink, not a traffic light. Aliases, not new declarations — they do not count against the
`--accent` budget.)

### 2.3 Theme plumbing

```css
:root, html[data-theme="light"] { /* light values */ }
html[data-theme="dark"]         { /* dark values */ }
```

Dark is not a filter or an inversion: `--rule` closes rather than opens, `--kind-*`
values are chosen for a dark ground, and `--accent` lightens to hold 5:1. `color-scheme`
is set per theme (`light` / `dark`) so native scrollbars and form controls follow, and
the document declares `<meta name="theme-color">` for each via a media query.

Delete the old tokens — `--bg`, `--bg-elevated`, `--bg-panel`, `--border`,
`--border-strong`, `--text`, `--text-dim`, `--text-faint` — and rename every use. A
half-renamed sheet is worse than either palette; the grep for old names must return zero
hits in `apps/viewer/src`.

---

## 3. Type

| Role | Family | Size / weight / tracking |
| :--- | :--- | :--- |
| Plate title, view title | **Source Serif 4** 600 | 15px, `font-variant: all-small-caps`, letter-spacing 0.01em |
| Section head | **Source Serif 4** 600 | 11px, uppercase, letter-spacing 0.16em, `--ink-dim` |
| Body / list item title | **Source Serif 4** 400 | 13px / 1.45 |
| Every figure, label, id, axis tick | **IBM Plex Mono** 400/500 | 9.5px–12px, `font-variant-numeric: tabular-nums` |
| Micro-label | IBM Plex Mono 500 | 9.5px, uppercase, letter-spacing 0.14em, `--ink-faint` |
| Big metric value | IBM Plex Mono 500 | 17px, tabular, `--ink` |

Self-host both families as woff2 in `apps/viewer/public/fonts/` and declare them with
`@font-face` + `font-display: swap` in `styles.css`. Fetch from Google Fonts
(`Source+Serif+4` 400/600, `IBM+Plex+Mono` 400/500, latin subset only) into that folder.
Fallback stacks must degrade without breaking the sheet: serif →
`Georgia, "Times New Roman", serif`; mono → `ui-monospace, "SF Mono", Menlo, monospace`.
No `@import` of a remote stylesheet at runtime — a local tool must render identically
offline.

---

## 4. Structure: the bone grid

- **Masthead** (was `.topbar`): 44px. Paper ground, no fill difference from the page.
  A 1px `--rule-strong` rule underneath, plus a 3px `--ink` top edge on the whole app.
  Brand: 15px serif all-small-caps `agentarena`, wordmark only. No icon, glyph, dot or
  square precedes it — the name alone is the mark.
- **Rail** (was `.sidebar`): 248px, `--paper-sunk`, right edge 1px `--rule`.
- **Canvas**: `--paper-sunk`. Its top strip holds the view switch, then a 1px `--rule`.
- **Detail**: 400px, `--paper`, left edge 1px `--rule`.
- Vertical rhythm: **4px** base unit. Gutters 12/16/24 only.
- Every section head carries a **numbered index** in mono, vermillion-free:
  `01 · RUNS`, `02 · PI SESSIONS`, `03 · ATTRIBUTES`. Index in `--ink-faint`,
  label in serif caps. Counts are mono figures right-aligned to the rail gutter,
  not chips. **Remove `.count-chip` styling entirely** — a number in brackets is enough.
- **Selection** = `--paper-tint` ground + 2px `--accent` left edge + `--ink` title.
  Never a glow, never a filled accent block.
- **Hover** = `--paper-tint` ground + right edge rule thickens 1px → keep layout stable
  (use `outline` or an inset pseudo-element, never a border that shifts the box).
- **Graph nodes**: `--paper-plate` fill, 1px `--rule`, 1px `--rule-strong` on the top
  edge, kind as a **3px left ink bar** + 9.5px mono uppercase kind label; title 13px
  serif; duration right-aligned mono in `--ink-dim`. Selected: 1px `--accent` border and
  a 3px `--accent` left bar. Node width snaps to a 4px grid.
- **Timeline bars**: solid ink ramp fill, 1px darker rule, square ends. Row labels mono
  left, duration mono right, axis ticks mono 9.5px, gridlines 1px `--rule` at 25%
  opacity (use `color-mix` with `--paper-sunk`, not alpha hex).
- **Tables/attribute rows** (detail panel): ruled rows, label left 9.5px mono caps,
  value right mono tabular, 1px `--rule` between rows, no zebra fill.
- **Buttons / view switch**: text-only. Inactive `--ink-faint` mono caps; active `--ink`
  with a 2px `--ink` underline sitting 4px below the baseline. No pills, no filled
  segmented control. `aria-pressed` still set — behaviour unchanged.
- **Motion**: 110ms `opacity` + `transform: translateY(1px)` settle on view mount, and
  a 1px rule that draws in on the masthead. Stagger ≤ 30ms. Wrap everything in
  `@media (prefers-reduced-motion: reduce) { animation: none; transition: none; }`.

---

## 5. What must not regress

This is a restyle, not a redesign of behaviour:

- Every class name currently produced by the components keeps working, or is renamed in
  the same change with all call sites updated. No orphan CSS, no unstyled markup.
- Same information density: nothing that was visible becomes hover-only.
- Graph layout (dagre), timeline scale math, tree indentation, turn grouping, and the
  selection store are untouched. **No changes under `apps/viewer/src/lib/`.**
- All existing tests keep passing and none is weakened or deleted. New assertions are
  welcome; edits to make an old assertion pass are not.
- Accessibility: contrast ≥ 4.5:1 for body text, ≥ 3:1 for micro-labels, axis ticks and
  bar fills against their ground; visible `:focus-visible` = 1px `--accent` outline with
  2px offset; `aria-*` attributes preserved.

## 6. Machine-checkable gates

`apps/viewer/test/design.test.ts` asserts all of the below by reading source text — it
renders nothing and adds no dependency. Every failure message names file, line, and the
offending text, so a red test reads as a design violation rather than a mystery.

**Palette and surface**

1. Every hex literal in `apps/viewer/src/styles.css` has hue outside 185°–265° **or**
   HSL saturation < 10%.
2. No `border-radius` value other than `0`.
3. No `box-shadow`, `linear-gradient(`, `radial-gradient(`, `conic-gradient(`,
   `backdrop-filter`, or `drop-shadow`.
4. Zero occurrences of the retired tokens (`--bg-elevated`, `--bg-panel`, `--border`,
   `--border-strong`, `--text-dim`, `--text-faint`, `#5b9dff`) anywhere in
   `apps/viewer/src/**`.
5. `var(--accent)` / `--accent-dim` values appear in at most 12 declarations.

**Tokens, not literals**

6. No hex or `rgba(` literal in `apps/viewer/src/components/*.tsx`,
   `apps/viewer/src/App.tsx`, or `apps/viewer/src/lib/format.ts`.
7. The `KIND_COLOR` block in `apps/viewer/src/lib/format.ts` contains only `var(--kind-`
   values.

**Both themes, not just one**

8. `styles.css` defines every token in §2.1 and §2.2 in a `:root`/`[data-theme="light"]`
   block **and** in a `[data-theme="dark"]` block — the two token name sets are identical,
   so no token can be theme-specific by accident. The same blocks are also checked
   against this document's own token tables in both directions (gate 8b): a token added
   to the sheet but not documented, or documented but not defined, fails. Comparing the
   themes only to each other cannot notice a token deleted from both, since the sets
   still match.
9. `styles.css` contains `color-scheme: light` and `color-scheme: dark`.
10. `index.html` sets `data-theme` on `<html>`, and the resolved theme is persisted
    (the string `arena.theme` appears in the source).

**Type and motion**

11. `@font-face` for `Source Serif 4` and `IBM Plex Mono` with `src: url("/fonts/…woff2")`;
    no `fonts.googleapis.com` or `fonts.gstatic.com`; every referenced file exists under
    `apps/viewer/public/fonts/`.
12. A `@media (prefers-reduced-motion: reduce)` block setting both `animation: none` and
    `transition: none`, including a `* { … }` rule so no animated selector is missed --
    and no `animation`/`transition` declaration with `!important` outside those blocks,
    since `*` has zero specificity and would lose to it.

**Coverage**

13. Every class name emitted by `apps/viewer/src/**/*.tsx` appears at least once in
    `styles.css` as `.name`. "Emitted" means every form this tree uses: a plain string,
    the literal parts of a template literal, a plain-string ternary arm, and a value
    supplied through a `className:` property on a node object. A class a helper function
    returns (e.g. `statusClass`) is resolved by reading the helper's body. A literal that
    is a comparison operand rather than class text (`{mode === "fancy" ? …}`) is not
    counted. A className with no literal at all (`className={cls}`, `className={map[k]}`)
    is unreadable by any scan, so it fails the gate instead of passing silently; none
    exists today, and making the classes literal on the call site is the fix.
    Exceptions must be listed inline in the test with a one-line reason
    (`react-flow__*` library classes are the expected set); a silent skip is a bug.

**No mark beside the name**

14. The masthead contains no icon element: `apps/viewer/src/components/TopBar.tsx` emits
    no `brand-mark` (and no `svg`, `img`, or `::before` glyph in the `.brand`), and
    `styles.css` contains no `.brand-mark` rule. The wordmark stands alone.

15. The theme switch names its **destination**, not its current state: the button's label
    is derived from the flipped value (`DARK` while light is active) and must not be a
    hardcoded `LIGHT`/`DARK`; `aria-pressed` still reports the current theme, and the
    control never listens to `prefers-color-scheme`.

**Fixes that must not regress**

These four fixed visible defects that the suite did not notice at the time, so each is
pinned at the level the bug lived rather than only in a screenshot.

16. `.tree-kind` has a pixel width of at least 86px — the width at which `RETRIEVAL`
    stops ellipsising to `RETRIEVA…`.
17. The minimap mask derives from `--paper-sunk` with partial opacity, and the map's own
    ground is bound to it too. A mask mixed from `--paper` is correct in light and a
    white wash over the dark ground; the library default is white in both.
18. `.timeline-axis` carries the same `2px solid transparent` left border as
    `.timeline-row`. Without it the axis track sits 2px left of the tracks below and no
    tick lines up with the bar it labels.
19. `.timeline-tick:first-child` anchors to `translateX(0)` and `:last-child` to
    `translateX(-100%)`. Centred on the track edges, the first label loses its first
    character and the last runs past the panel.
20. Every node returned by `layoutTrace` carries `initialWidth`/`initialHeight`.
    React Flow draws no mini node for a node it has not measured, and it only measures
    by observing the DOM, so without this seed the minimap is an empty frame on first
    paint.

If a gate cannot pass because another unit left something behind, the gate stays and the
unit reports `Status: ISSUES` with the anchor. Deleting a gate to make CI green is a
contract violation, not a fix.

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

Paper and ink, warm. All values are the *only* legal colors for their role.

| Token | Hex | Role |
| :--- | :--- | :--- |
| `--paper` | `#f7f4ee` | page ground, plate interiors |
| `--paper-sunk` | `#efeae0` | canvas ground, rail ground, sunken wells |
| `--paper-plate` | `#fbf9f5` | raised plate (graph node, turn row, detail block) |
| `--paper-tint` | `#f2ede3` | selected row / hovered row ground |
| `--ink` | `#2a2622` | primary text, plate rules on emphasis |
| `--ink-dim` | `#6a6259` | secondary text, values |
| `--ink-faint` | `#9a9086` | tertiary text, inactive labels |
| `--rule` | `#d8d0c2` | hairline structure (the default border) |
| `--rule-strong` | `#b9ae9c` | emphasised rule: plate top edge, axis, table header |
| `--accent` | `#b23a2e` | vermillion. Selection, live, error, active view. **< 5% of pixels** |
| `--accent-dim` | `#c98a80` | accent at rest (inactive tick, disabled accent) |

Ink ramp for span kinds. Warm earth only — no hue in the 185°–265° band. Each kind must
be distinguishable **by value alone** (the printer's black-and-white test) and may use
its low-chroma hue as a second cue.

| Token | Hex | Kind |
| :--- | :--- | :--- |
| `--kind-agent` | `#2a2622` | agent |
| `--kind-llm` | `#6e4a3c` | llm |
| `--kind-tool` | `#4c5b3a` | tool |
| `--kind-retrieval` | `#3e5750` | retrieval |
| `--kind-embedding` | `#5c6b4a` | embedding |
| `--kind-thinking` | `#9a7b3f` | thinking |
| `--kind-message` | `#8a8175` | message |
| `--kind-loop` | `#b0812f` | loop |
| `--kind-node` | `#a8672f` | node |
| `--kind-error` | `#b23a2e` | error |
| `--kind-custom` | `#7e7568` | custom |

Status: `--ok` = `#4c5b3a`, `--warn` = `#b0812f`, `--err` = `#b23a2e`, `--run` = `#3e5750`.
(`--err`, `--warn`, `--ok` reuse ramp values on purpose: status is a kind of ink, not a
traffic light.)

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
  Brand: 15px serif all-small-caps `agentarena`, preceded by a 9px `--accent` square
  (not a circle).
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

`apps/viewer/test/design.test.ts` must assert, by reading `apps/viewer/src/styles.css`
as text and by rendering nothing:

1. Every hex literal in the file has hue outside 185°–265° **or** HSL saturation < 10%.
2. No `border-radius` value other than `0`.
3. No `box-shadow`, `gradient(`, `backdrop-filter`, or `drop-shadow`.
4. Zero occurrences of the retired tokens (`--bg-elevated`, `--bg-panel`, `--border`,
   `--border-strong`, `--text-dim`, `--text-faint`, `#5b9dff`).
5. `--accent` appears in at most 12 declarations (the <5% surfaces budget).

A second assertion pass over `apps/viewer/src/**/*.tsx` checks no hex literal is used
inline — colors come from tokens only.

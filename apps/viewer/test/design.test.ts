import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The bones contract, asserted against source text.
 *
 * These tests render nothing. `docs/design-bones.md` is the spec and this file is
 * its enforcement: every value in that document that can be read off the source
 * is read off the source here, so "we followed the design" is a red or green
 * test rather than a claim in a report.
 *
 * Two habits matter more than any single assertion:
 *
 * 1. Failure messages name file, line, and the offending text. A gate that says
 *    "expected true to be false" costs more to investigate than it saves.
 * 2. A gate is never weakened to make the suite pass. If the code is wrong, the
 *    test stays red. The one place checks are skipped is when a file is missing
 *    entirely, and that is reported as a skip with a reason, not a pass.
 */

const viewerDir = fileURLToPath(new URL("..", import.meta.url));
const srcDir = join(viewerDir, "src");
const stylesPath = join(srcDir, "styles.css");
const indexPath = join(viewerDir, "index.html");
const formatPath = join(srcDir, "lib/format.ts");
const topBarPath = join(srcDir, "components/TopBar.tsx");

const styles = readFileSync(stylesPath, "utf8");

/** Source files under src/, excluding the stylesheet itself. */
function sourceFiles(dir = srcDir): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...sourceFiles(full));
    } else if (/\.(tsx?|css)$/.test(entry) && full !== stylesPath) {
      out.push(full);
    }
  }
  return out;
}

/** `path:line: text` for each line matching `re`, or `[]`. */
function find(file: string, re: RegExp): string[] {
  const hits: string[] = [];
  readFileSync(file, "utf8")
    .split("\n")
    .forEach((line, index) => {
      if (re.test(line)) hits.push(`${relative(viewerDir, file)}:${index + 1}: ${line.trim()}`);
    });
  return hits;
}

/** The `{...}` block that follows a selector, for reading one token set at a time. */
function blockAfter(source: string, selector: string): string | null {
  const start = source.indexOf(selector);
  if (start === -1) return null;
  const open = source.indexOf("{", start);
  if (open === -1) return null;
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth === 0) return source.slice(open + 1, i);
    }
  }
  return null;
}

function tokensIn(block: string): string[] {
  return [...block.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]);
}

describe("palette and surface", () => {
  it("1. every hex in styles.css is warm or neutral, never blue (hue 185-265 with saturation)", () => {
    const offenders: string[] = [];
    styles.split("\n").forEach((line, index) => {
      for (const match of line.matchAll(/#([0-9a-fA-F]{3,6})\b/g)) {
        let hex = match[1];
        if (hex.length === 3) hex = [...hex].map((c) => c + c).join("");
        const r = parseInt(hex.slice(0, 2), 16) / 255;
        const g = parseInt(hex.slice(2, 4), 16) / 255;
        const b = parseInt(hex.slice(4, 6), 16) / 255;
        const max = Math.max(r, g, b);
        const min = Math.min(r, g, b);
        const l = (max + min) / 2;
        const d = max - min;
        if (d === 0) continue; // pure grey: no hue to police
        const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
        if (s < 0.1) continue; // near-neutral: a warm grey, allowed
        let h: number;
        if (max === r) h = ((g - b) / d) % 6;
        else if (max === g) h = (b - r) / d + 2;
        else h = (r - g) / d + 4;
        h *= 60;
        if (h < 0) h += 360;
        if (h > 185 && h < 265) {
          offenders.push(`src/styles.css:${index + 1}: #${hex} is hue ${h.toFixed(0)}°`);
        }
      }
    });
    expect(offenders, `blue-family colours found:\n${offenders.join("\n")}`).toEqual([]);
  });

  it("2. no border-radius other than 0", () => {
    const hits = styles
      .split("\n")
      .map((line, i) => ({ line: line.trim(), n: i + 1 }))
      .filter(({ line }) => /border-radius\s*:/.test(line) && !/border-radius\s*:\s*0\s*;?\s*$/.test(line))
      .map(({ line, n }) => `src/styles.css:${n}: ${line}`);
    expect(hits, `rounded corners found:\n${hits.join("\n")}`).toEqual([]);
  });

  it("3. no shadow, gradient, backdrop-filter or drop-shadow", () => {
    const hits = find(stylesPath, /box-shadow|linear-gradient\(|radial-gradient\(|conic-gradient\(|backdrop-filter|drop-shadow/);
    expect(hits, `fill effects found:\n${hits.join("\n")}`).toEqual([]);
  });

  it("4. retired tokens are gone from every source file", () => {
    const retired = ["--bg-elevated", "--bg-panel", "--border:", "--border-strong", "--text-dim", "--text-faint", "#5b9dff"];
    const hits: string[] = [];
    for (const file of sourceFiles()) {
      for (const token of retired) {
        for (const hit of find(file, new RegExp(escapeRegExp(token)))) hits.push(`${hit}  <- retired token ${token}`);
      }
    }
    expect(hits, `retired tokens still referenced:\n${hits.join("\n")}`).toEqual([]);
  });

  it("5. accent is used in at most 12 declarations", () => {
    const hits = find(stylesPath, /var\(--accent/);
    expect(hits.length, `accent declarations:\n${hits.join("\n")}`).toBeLessThanOrEqual(12);
  });
});

describe("tokens, not literals", () => {
  it("6. components carry no hex or rgba literals", () => {
    const hits: string[] = [];
    for (const file of sourceFiles()) {
      if (!file.endsWith(".tsx") && !file.endsWith(".ts")) continue;
      for (const hit of find(file, /#[0-9a-fA-F]{3,8}\b|rgba?\(/)) hits.push(hit);
    }
    expect(hits, `colour literals in components:\n${hits.join("\n")}`).toEqual([]);
  });

  it("7. KIND_COLOR holds only var(--kind-*) values", () => {
    const block = blockAfter(readFileSync(formatPath, "utf8"), "KIND_COLOR");
    expect(block, "KIND_COLOR block not found in src/lib/format.ts").not.toBeNull();
    const values = [...block!.matchAll(/:\s*"([^"]+)"/g)].map((m) => m[1]);
    expect(values.length).toBeGreaterThan(0);
    const bad = values.filter((v) => !v.startsWith("var(--kind-"));
    expect(bad, `KIND_COLOR values that are not kind tokens: ${bad.join(", ")}`).toEqual([]);
  });
});

describe("both themes, not just one", () => {
  it("8. light and dark declare exactly the same token names", () => {
    const lightBlock = blockAfter(styles, ':root, html[data-theme="light"]');
    const darkBlock = blockAfter(styles, 'html[data-theme="dark"]');
    expect(lightBlock, ':root, html[data-theme="light"] block not found').not.toBeNull();
    expect(darkBlock, 'html[data-theme="dark"] block not found').not.toBeNull();
    const light = new Set(tokensIn(lightBlock!));
    const dark = new Set(tokensIn(darkBlock!));
    const onlyLight = [...light].filter((t) => !dark.has(t));
    const onlyDark = [...dark].filter((t) => !light.has(t));
    expect(
      { onlyLight, onlyDark },
      `token sets differ (light ${light.size}, dark ${dark.size}) — a token that exists in one theme and not the other renders as an inherited value in the other`,
    ).toEqual({ onlyLight: [], onlyDark: [] });
  });

  it("8b. the theme blocks define exactly the tokens the contract documents", () => {
    /**
     * Gate 8 as first written compared the two theme blocks to each other, which
     * cannot notice a token deleted from BOTH — the sets still match, and the value
     * it used to hold silently falls back to an inherited one. The documented token
     * list in docs/design-bones.md §2.1–§2.2 is the authority, so compare against it
     * in both directions: nothing defined that the contract does not document, and
     * nothing documented that the sheet does not define.
     */
    const doc = readFileSync(join(viewerDir, "../../docs/design-bones.md"), "utf8");
    const section = doc.slice(doc.indexOf("### 2.1 Grounds and ink"), doc.indexOf("### 2.3"));
    const documented = new Set([...section.matchAll(/\|\s*`(--[a-z0-9-]+)`\s*\|/g)].map((m) => m[1]!));
    expect(documented.size, "no tokens found in docs/design-bones.md §2.1-2.2").toBeGreaterThan(15);

    const lightBlock = blockAfter(styles, ':root, html[data-theme="light"]')!;
    const defined = new Set(tokensIn(lightBlock));
    const missing = [...documented].filter((t) => !defined.has(t));
    const undocumented = [...defined].filter((t) => !documented.has(t));
    expect(
      { missing, undocumented },
      `the sheet and the contract disagree: undocumented=${undocumented.join(", ") || "none"}, ` +
        `missing=${missing.join(", ") || "none"}`,
    ).toEqual({ missing: [], undocumented: [] });
  });

  it("9. both color-scheme values are declared", () => {
    expect(styles, "color-scheme: light missing").toMatch(/color-scheme:\s*light/);
    expect(styles, "color-scheme: dark missing").toMatch(/color-scheme:\s*dark/);
  });

  it("10. the theme is explicit, persisted, and never derived from the OS", () => {
    const html = readFileSync(indexPath, "utf8");
    expect(html, "index.html does not set data-theme on <html>").toMatch(/<html[^>]*data-theme=/);
    expect(html, "the persisted theme key `arena.theme` does not appear in index.html").toContain("arena.theme");
    const osDriven = [...find(indexPath, /prefers-color-scheme/), ...find(stylesPath, /prefers-color-scheme:\s*dark/)];
    expect(osDriven, `theme derived from the OS:\n${osDriven.join("\n")}`).toEqual([]);
  });
});

describe("type and motion", () => {
  it("11. fonts are local and every referenced file exists", () => {
    const fontsDir = join(viewerDir, "public/fonts");
    for (const family of ["Source Serif 4", "IBM Plex Mono"]) {
      expect(styles, `@font-face for ${family} missing`).toContain(family);
    }
    const remote = find(stylesPath, /fonts\.googleapis\.com|fonts\.gstatic\.com/);
    expect(remote, `remote font reference:\n${remote.join("\n")}`).toEqual([]);
    const referenced = [...styles.matchAll(/url\("(\/fonts\/[^"]+)"\)/g)].map((m) => m[1]);
    expect(referenced.length, "no local font files referenced from styles.css").toBeGreaterThan(0);
    const missing = referenced.filter((path) => !existsSync(join(viewerDir, "public", path.replace(/^\//, ""))));
    expect(missing, `font files referenced but absent from public/fonts: ${missing.join(", ")}`).toEqual([]);
    expect(readdirSync(fontsDir).filter((f) => f.endsWith(".woff2")).length).toBeGreaterThan(0);
  });

  it("12. reduced motion turns off both animation and transition", () => {
    // There may be more than one reduced-motion block (a component-scoped one plus a
    // global one). Collect them all: the contract is that together they disable both
    // properties, and a `*` block that sets both is what actually enforces it.
    const blocks: string[] = [];
    for (let at = styles.indexOf("@media (prefers-reduced-motion: reduce)"); at !== -1; ) {
      const open = styles.indexOf("{", at);
      let depth = 0;
      let end = -1;
      for (let i = open; i < styles.length; i++) {
        if (styles[i] === "{") depth++;
        else if (styles[i] === "}") {
          depth--;
          if (depth === 0) {
            end = i;
            break;
          }
        }
      }
      if (end === -1) break;
      blocks.push(styles.slice(open + 1, end));
      at = styles.indexOf("@media (prefers-reduced-motion: reduce)", end);
    }
    expect(blocks.length, "no prefers-reduced-motion block").toBeGreaterThan(0);
    const all = blocks.join("\n");
    expect(all, "animation is not disabled under reduced motion").toMatch(/animation:\s*none/);
    expect(all, "transition is not disabled under reduced motion").toMatch(/transition:\s*none/);
    // Every animated property in the sheet must be reachable by a universal rule,
    // otherwise a scoped block silently leaves other motion running.
    expect(
      all,
      "reduced motion is only applied to individual selectors; add a `* { animation: none; transition: none }` block so nothing is missed",
    ).toMatch(/\*\s*\{[^}]*animation:\s*none/);

    /**
     * A `!important` animation outside these blocks defeats the override entirely.
     *
     * `*` has zero specificity and a media query adds none, so
     * `.pill { animation: spin !important }` in the ordinary sheet wins over
     * `* { animation: none !important }` inside the reduced-motion block. That rule
     * was added to this sheet as a probe and this gate passed -- twenty green tests
     * while reduced motion was violated. The universal override is only as strong as
     * the strongest thing it has to beat, so nothing outside these blocks may claim
     * animation or transition with `!important`.
     */
    const outside = styles.replace(/@media \(prefers-reduced-motion: reduce\)[\s\S]*?\n\}/g, "");
    expect(
      outside,
      "an `animation` or `transition` declaration outside the reduced-motion blocks uses " +
        "`!important`, which outranks the `*` override and silently keeps motion running " +
        "for readers who asked for less",
    ).not.toMatch(/(?:^|[;{])\s*(?:animation|transition)[^;{}]*!important/g);
  });
});

/**
 * The raw value of every `className=` / `className:` occurrence, up to its matching
 * close, so every form this tree uses to put a class on a node is visible:
 *
 *   className="a b"                      a plain string
 *   className={`a${x ? " b" : ""}`}      a template with conditional chunks
 *   className={cond ? "a" : "b"}         a plain-string ternary (TopBar.tsx:87)
 *   className: cond ? "a" : undefined    a node prop object (GraphView.tsx:147)
 *
 * The first version of gate 13 handled only the first two, so a class introduced in
 * either of the others shipped unstyled with the suite green. Both are covered now,
 * and a class a helper returns (TraceNode.tsx `statusClass`) is resolved by reading
 * that helper's body -- see `helperClassTokens`.
 *
 * What this scan cannot see, and does not pretend to: a className whose value is a
 * bare identifier or an index expression with no literal at the call site --
 * `className={cls}`, `className={map[k]}`, `className={styles.foo}`. There is no text
 * to read, so no scan can find the classes. Rather than leave that as a silent hole,
 * gate 13 fails on such a site and asks for the classes to be made visible; see
 * `opaqueClassSites`. Refactoring TopBar.tsx:110's ternary into a lookup table is
 * exactly the change that would trip it, which is the point.
 *
 * This is a scan, not a parser, on purpose: `typescript` is a dependency, but
 * `ts.createSourceFile` costs ~40s for this tree under vitest, which is far too slow
 * for a gate that should run on every save.
 */
function classNameValues(source: string): string[] {
  const out: string[] = [];
  for (const match of source.matchAll(/className\s*[=:]\s*/g)) {
    const start = (match.index ?? 0) + match[0].length;
    const first = source[start];
    if (first === '"' || first === "'") {
      const end = source.indexOf(first, start + 1);
      out.push(source.slice(start + 1, end));
      continue;
    }
    // Brace-balanced for a JSX attribute; newline/comma-terminated for an object
    // property. The opening brace is consumed as the initial depth, not re-counted --
    // counting it twice made the scan run past the attribute and swallow whole JSX
    // subtrees, which is how prose like "nowrap" first appeared as a class name.
    const braced = first === "{";
    let depth = braced ? 1 : 0;
    let end = braced ? start + 1 : start;
    for (; end < source.length; end++) {
      const ch = source[end];
      if (ch === "{" || ch === "(" || ch === "[") depth++;
      else if (ch === "}" || ch === ")" || ch === "]") {
        depth--;
        if (depth === 0) break;
      } else if (!braced && (ch === "\n" || ch === ",")) break;
    }
    // `end + 1` so a braced value keeps its closing brace. Slicing to `end` alone left
    // it off, which made a `value.endsWith("}")` test downstream always false -- the
    // guard in `opaqueClassSites` did nothing at all until this was fixed.
    out.push(source.slice(start, braced ? end + 1 : end));
  }
  return out;
}

/**
 * Class-shaped literals inside a className value.
 *
 * Only quoted/template literals count, so the prose in a JSX text node can never be
 * mistaken for a class. A condition inside `${...}` is not class text, but its arms
 * are, so every nested literal is read.
 */
/**
 * A className value with its conditions removed, leaving only what can become text.
 *
 * `` className={mode === "fancy" ? "panel" : "plain"} `` put `fancy` into the emitted
 * set: the scan read every literal in the attribute, and a comparison operand is a
 * literal too. That fails red rather than green, so it was never a hole in the
 * guarantee -- but a gate that reports a class the UI never has sends the reader
 * hunting for a stylesheet rule they do not need.
 *
 * A ternary's condition is not class text and cannot be, so everything before the
 * first depth-0 `?` is dropped; both branches are kept.
 */
function classText(value: string): string {
  // Unwrap the JSX attribute's braces first. Leaving them on put the ternary's `?` at
  // depth 1, where a depth-0 scan never reaches it -- so `fancy` from
  // `{mode === "fancy" ? ...}` was still reported as a class until this line existed.
  let inner = value;
  if (inner.startsWith("{") && inner.endsWith("}")) inner = inner.slice(1, -1);
  let depth = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if (ch === "?" && depth === 0) return inner.slice(i + 1);
  }
  return inner;
}

/**
 * ClassName values that contain no string literal at all, so their classes are not
 * reachable by any scan: `className={cls}`, `className={map[k]}`, `className={styles.x}`.
 *
 * No such site exists today. The gate fails if one appears, because the alternative is
 * a class that ships unstyled with the suite green -- the exact failure this gate was
 * built to prevent -- and a comment in an exceptions list is not a substitute for
 * noticing. If a future refactor genuinely needs the form, add the classes it can
 * produce to the emitted set by hand and delete the site from this list.
 */
function opaqueClassSites(source: string): string[] {
  const out: string[] = [];
  for (const value of classNameValues(source)) {
    const wrapped = value.startsWith("{") && value.endsWith("}");
    if (!wrapped) continue;
    const inner = value.slice(1, -1).trim();
    if (!inner || /["'`]/.test(inner)) continue;
    // Only a value that is nothing but a name or an index into one is opaque; anything
    // with an operator or a call has text the scan can read (or a helper to resolve).
    if (/^[A-Za-z_$][\w$.]*(?:\[[^\]]*\])?$/.test(inner)) out.push(inner);
  }
  return out;
}

function classLiterals(value: string): string[] {
  const out: string[] = [];
  for (const match of classText(value).matchAll(/"([^"\n]*)"|'([^'\n]*)'|`([^`]*)`/g)) {
    const literal = match[1] ?? match[2] ?? match[3] ?? "";
    for (const part of literal.split(/\$\{[^}]*\}/)) {
      if (part.trim()) out.push(part);
    }
    // The expressions inside a template are visited separately so a ternary arm in
    // `${x ? " open" : ""}` is counted.
    for (const expr of literal.matchAll(/\$\{([^}]*)\}/g)) out.push(...classLiterals(expr[1] ?? ""));
  }
  return out;
}

/** Names of helpers called as a bare expression inside a className template. */
function interpolatedHelpers(value: string): string[] {
  const out: string[] = [];
  for (const expr of value.matchAll(/\$\{([^}]*)\}/g)) {
    const bare = /^([A-Za-z_$][\w$]*)\s*\((?:[^()]|\([^()]*\))*\)$/.exec((expr[1] ?? "").trim());
    if (bare) out.push(bare[1]);
  }
  return out;
}

/** The class literals a named helper can return, read from its body across src/. */
function helperClassTokens(name: string): string[] {
  for (const file of sourceFiles()) {
    if (!file.endsWith(".ts") && !file.endsWith(".tsx")) continue;
    const source = readFileSync(file, "utf8");
    const pattern = new RegExp(
      // The optional `: ReturnType` matters: `formatDuration` is declared
      // `function formatDuration(ts: number): string {`, and a pattern expecting the
      // brace straight after the parameter list reports it as missing.
      `(?:function\\s+${name}\\s*\\([^)]*\\)\\s*(?::[^{;=]*)?\\{|` +
        `(?:const|let)\\s+${name}\\s*=\\s*\\([^)]*\\)\\s*(?::[^=]*)?=>\\s*\\{)`,
    );
    const found = pattern.exec(source);
    if (!found) continue;
    let depth = 0;
    for (let i = found.index + found[0].length - 1; i < source.length; i++) {
      if (source[i] === "{") depth++;
      else if (source[i] === "}") {
        depth--;
        if (depth === 0) return classLiterals(source.slice(found.index, i + 1));
      }
    }
  }
  return [];
}

describe("coverage", () => {
  /**
   * Library classes are not ours to style. Everything else emitted by our own
   * components must have a rule, because an unstyled element falls back to
   * inherited values and looks almost-but-not-quite designed — the failure mode
   * this gate exists to catch.
   */
  const LIBRARY_PREFIXES = ["react-flow__"];

  it("13. every class our components emit is styled in styles.css", () => {
    const emitted = new Set<string>();
    const add = (literal: string) => {
      for (const token of literal.split(/\s+/)) {
        if (token && /^[a-z][a-z0-9-]*$/.test(token)) emitted.add(token);
      }
    };
    for (const file of sourceFiles()) {
      if (!file.endsWith(".tsx")) continue;
      const source = readFileSync(file, "utf8");
      const opaque = opaqueClassSites(source);
      expect(
        opaque,
        `${relative(viewerDir, file)}: className is set from ${opaque
          .map((v) => `\`${v}\``)
          .join(", ")}, which contains no literal a scan can read, so the classes it ` +
          `applies are invisible to gate 13. Make the classes literal at the call site, ` +
          `or add them to the emitted set by hand.`,
      ).toEqual([]);
      for (const value of classNameValues(source)) {
        for (const literal of classLiterals(value)) add(literal);
        // A class a helper returns is invisible at the call site; read the helper.
        for (const helper of interpolatedHelpers(value)) {
          for (const literal of helperClassTokens(helper)) add(literal);
        }
      }
    }
    const styled = new Set([...styles.matchAll(/\.([a-zA-Z][a-zA-Z0-9_-]*)/g)].map((m) => m[1]));
    const unstyled = [...emitted]
      .filter((name) => !LIBRARY_PREFIXES.some((prefix) => name.startsWith(prefix)))
      .filter((name) => !styled.has(name))
      .sort();
    expect(
      unstyled,
      `classes emitted by components with no rule in styles.css: ${unstyled.join(", ")}`,
    ).toEqual([]);
  });
});

describe("regression pins for fixes that shipped without a test", () => {
  /**
   * Each of these fixed a visible defect that every test stayed green through, so
   * each was verified only by a screenshot -- and a screenshot cannot fail. They are
   * pinned here at the level the bug lived: the rule that had the wrong value.
   */

  it("16. the tree kind column is wide enough for RETRIEVAL", () => {
    // At 62px this ellipsised to "RETRIEVA...", which reads as a different word and
    // made a retrieval span look like something else entirely.
    const rule = /\.tree-kind\s*\{[^}]*\}/.exec(styles)?.[0] ?? "";
    expect(rule, "no .tree-kind rule in styles.css").not.toBe("");
    const width = /width:\s*(\d+)px/.exec(rule);
    expect(width, ".tree-kind has no pixel width, so the kind column can truncate").not.toBeNull();
    expect(
      Number(width?.[1]),
      ".tree-kind is narrower than 86px, which ellipsises RETRIEVAL to RETRIEVA...",
    ).toBeGreaterThanOrEqual(86);
  });

  it("17. the minimap mask follows the ground in both themes", () => {
    // The mask is the area outside the viewport window; React Flow defaults it to a
    // translucent white, which became a bright slab over the dark ground. Mixing it
    // from --paper then washed the node dots out in dark. It must derive from
    // --paper-sunk, the token that tracks both grounds.
    const mask = /--xy-minimap-mask-background-color-props:\s*([^;]+);/.exec(styles)?.[1] ?? "";
    expect(mask, "the minimap mask is not bound to a theme token").not.toBe("");
    expect(mask, `the minimap mask is built from \`${mask.trim()}\`, not --paper-sunk`).toContain(
      "var(--paper-sunk)",
    );
    expect(mask, "the minimap mask is fully opaque, so it hides the node dots").toMatch(/\d+%/);
    // The map's own ground must be bound too, or the map floats on library grey.
    expect(styles, "the minimap background is not bound to a token").toMatch(
      /--xy-minimap-background-color-props:\s*var\(--paper-sunk\)/,
    );
  });

  it("18. the timeline axis is in register with the rows it labels", () => {
    // The rows carry a 2px transparent left border for the selection mark; the axis
    // did not, so every tick sat 2px left of its bar. Measured before the fix:
    // axis track x=488, row track x=490.
    const axis = /\.timeline-axis\s*\{[^}]*\}/.exec(styles)?.[0] ?? "";
    expect(axis, "no .timeline-axis rule").not.toBe("");
    expect(
      axis,
      "the axis has no left border, so it is 2px out of register with the rows",
    ).toMatch(/border-left:\s*2px\s+solid\s+transparent/);

    const rows = /\.timeline-row\s*\{[^}]*\}/.exec(styles)?.[0] ?? "";
    expect(rows, "the rows' 2px left border changed; the axis offset must move with it").toMatch(
      /border-left:\s*2px\s+solid\s+transparent/,
    );
  });

  it("19. the end ticks anchor to the track edge instead of their centre", () => {
    // Centred on the track edge, `0ms` lost its first character and the last label
    // ran past the panel.
    expect(styles, "the first tick is not anchored left").toMatch(
      /\.timeline-tick:first-child\s*\{[^}]*transform:\s*translateX\(0\)/,
    );
    expect(styles, "the last tick is not anchored right").toMatch(
      /\.timeline-tick:last-child\s*\{[^}]*transform:\s*translateX\(-100%\)/,
    );
  });
});

describe("the wordmark stands alone", () => {
  it("14. no icon, glyph or square sits beside the name", () => {
    const topBar = readFileSync(topBarPath, "utf8");
    expect(topBar, "TopBar still emits brand-mark").not.toContain("brand-mark");
    expect(styles, "styles.css still styles .brand-mark").not.toMatch(/\.brand-mark\b/);
    const brandElement = /className="brand"[\s\S]{0,400}?<\/div>/.exec(topBar)?.[0] ?? "";
    expect(brandElement, "an <svg> sits in the masthead brand").not.toMatch(/<svg|<img/);
    expect(brandElement, "the brand is not the wordmark alone").toMatch(/agentarena/);
  });
});

describe("the theme switch names its destination", () => {
  it("15. the label reads the target theme, and the state follows the document", () => {
    const topBar = readFileSync(topBarPath, "utf8");
    // A switch labelled with the current state is a caption. It must name where the
    // click goes, which means the rendered text is derived from the flipped value.
    const button = /<button[\s\S]*?className="theme-toggle"[\s\S]*?<\/button>/.exec(topBar)?.[0] ?? "";
    expect(button, "no .theme-toggle button in TopBar.tsx").not.toBe("");
    expect(button, "the toggle label is a hardcoded theme name").toMatch(/\{[^}]*[Nn]ext[^}]*\}/);
    expect(button, "the toggle label is a literal LIGHT/DARK").not.toMatch(/>\s*(LIGHT|DARK)\s*</);
    // aria-pressed must describe the current theme, not the label.
    expect(button, "aria-pressed is missing").toMatch(/aria-pressed=/);
    // State is seeded from the document so the button never invents a theme.
    expect(topBar, "the toggle does not read document.dataset.theme").toContain("dataset.theme");
    expect(topBar, "the toggle listens to the OS").not.toMatch(/prefers-color-scheme|matchMedia/);
  });
});

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

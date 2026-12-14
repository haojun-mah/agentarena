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
  });
});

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
    for (const file of sourceFiles()) {
      if (!file.endsWith(".tsx")) continue;
      const source = readFileSync(file, "utf8");
      // className="a b" and the literal segments of className={`a${x ? " b" : ""}`}
      for (const match of source.matchAll(/className=(?:"([^"]*)"|\{`([^`]*)`\})/g)) {
        const raw = match[1] ?? match[2] ?? "";
        // Drop ${...} expressions, then split what remains.
        for (const token of raw.replace(/\$\{[^}]*\}/g, " ").split(/[\s"`]+/)) {
          if (token && /^[a-z][a-z0-9-]*$/.test(token)) emitted.add(token);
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

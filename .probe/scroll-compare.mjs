// Scroll-frame cost on a given build: the first scroll after mount, then a
// settled one, so the two conditions are named apart and never averaged.
//
//   node .probe/scroll-compare.mjs <url> <label>
//
// The scroller differs by build, which bit the first version of this probe: the
// windowed build scrolls `.timeline-scroll` (added by iteration 19), while the
// pre-window build scrolls `.timeline` itself, so a probe that only knows one
// selector silently measures nothing on the other build.
const { spawn } = await import("node:child_process");
const { mkdtempSync } = await import("node:fs");
const { join } = await import("node:path");
const CHROME = "/home/haojunsecondbrain/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome";
const url = process.argv[2] ?? "http://127.0.0.1:4620/";
const label = process.argv[3] ?? "ctl10k";
const view = process.argv[4] ?? "timeline";
const profile = mkdtempSync(join(process.env.HOME, ".cache", "arena-sc-"));
// A random port, not a fixed one: a stale Chrome from an earlier run holds 9333
// and the probe then talks to the old page instead of the build under test.
const port = 9400 + Math.floor(Math.random() * 300);
const chrome = spawn(CHROME, ["--headless=new", "--disable-gpu", "--no-sandbox", "--no-first-run",
  `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--window-size=1400,900", "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let page;
for (let i = 0; i < 150; i++) { try { const l = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); page = l.find((t) => t.type === "page"); if (page) break; } catch {} await sleep(100); }
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let id = 1; const pend = new Map();
ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { const p = pend.get(m.id); pend.delete(m.id); m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result); } };
const send = (method, params = {}) => { const i = id++; ws.send(JSON.stringify({ id: i, method, params })); return new Promise((resolve, reject) => pend.set(i, { resolve, reject })); };
const evaluate = (expression) => send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }).then((r) => r.result.value);
const SCRAPER = `document.querySelector(".timeline-scroll") ?? document.querySelector(".timeline") ?? document.scrollingElement`;
const sixScrolls = `(async () => {
  const box = ${SCRAPER};
  if (!box) return "no-scroller";
  const t = []; let last = performance.now();
  for (let i = 0; i < 6; i++) {
    box.scrollTop += 600;
    await new Promise((r) => requestAnimationFrame(r));
    const now = performance.now(); t.push(+(now - last).toFixed(0)); last = now;
  }
  return JSON.stringify(t);
})()`;
await send("Page.enable"); await send("Runtime.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
await send("Page.navigate", { url });
for (let i = 0; i < 300; i++) { if (await evaluate(`[...document.querySelectorAll(".list-item-title")].some(e => e.textContent === ${JSON.stringify(label)})`).catch(() => false)) break; await sleep(100); }
await evaluate(`(() => { const hit = [...document.querySelectorAll(".list-item")].find(el => el.querySelector(".list-item-title")?.textContent === ${JSON.stringify(label)}); hit?.click(); return !!hit; })()`);
for (let i = 0; i < 300; i++) { if ((await evaluate(`document.querySelector(".trace-title")?.textContent ?? ""`).catch(() => "")) === label) break; await sleep(100); }
if (view !== "timeline") {
  await evaluate(`(() => { const b = [...document.querySelectorAll("button, .tab, [role=tab]")].find(el => (el.textContent || "").trim().toLowerCase() === ${JSON.stringify(view)}); b?.click(); return !!b; })()`);
}
const scroller = await evaluate(`(() => { const b = ${SCRAPER}; return JSON.stringify({ cls: b?.className ?? null, sh: b?.scrollHeight ?? null, ch: b?.clientHeight ?? null, rows: document.querySelectorAll(".timeline-row").length }); })()`);
const first = await evaluate(sixScrolls);
await sleep(1500);
const settled = await evaluate(sixScrolls);
const median = (raw) => { try { const v = JSON.parse(raw).slice(1).sort((a, b) => a - b); return v[Math.floor(v.length / 2)]; } catch { return null; } };
console.log("SCROLL", label, "scroller", scroller, "first", first, "settled", settled, "median", median(first) + "/" + median(settled));
ws.close(); chrome.kill("SIGKILL"); process.exit(0);

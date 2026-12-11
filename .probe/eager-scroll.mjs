// Counts real DOM elements, not CDP `Performance.getMetrics` `Nodes`.
//
// Iteration 19 published a table whose node cells came from that CDP counter.
// The counter is GC-dependent (identical pages read 1,214-2,827), and one of the
// cells was a peak sampled before a renderer crash, so the three cells cannot be
// compared with each other. This probe answers the question the table was really
// asking: how many elements does the document hold once the view has settled.
//
//   node .probe/elements.mjs <url> <label> [view]
const { spawn } = await import("node:child_process");
const { mkdtempSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const CHROME = "/home/haojunsecondbrain/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome";
const url = process.argv[2] ?? "http://127.0.0.1:4601/";
const label = process.argv[3] ?? "ctl2k";
const view = process.argv[4] ?? "timeline";
const out = process.argv[5] ?? null;
const profile = mkdtempSync(join(process.env.HOME, ".cache", "arena-el-"));
const port = 9700 + Math.floor(Math.random() * 200);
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
await send("Page.enable"); await send("Runtime.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
const t0 = Date.now();
await send("Page.navigate", { url });
for (let i = 0; i < 300; i++) { if (await evaluate(`[...document.querySelectorAll(".list-item-title")].some(e => e.textContent === ${JSON.stringify(label)})`).catch(() => false)) break; await sleep(100); }
await evaluate(`(() => { const hit = [...document.querySelectorAll(".list-item")].find(el => el.querySelector(".list-item-title")?.textContent === ${JSON.stringify(label)}); hit?.click(); return !!hit; })()`);
for (let i = 0; i < 300; i++) { if ((await evaluate(`document.querySelector(".trace-title")?.textContent ?? ""`).catch(() => "")) === label) break; await sleep(100); }
if (view !== "timeline") {
  await evaluate(`(() => { const b = [...document.querySelectorAll("button, .tab, [role=tab]")].find(el => (el.textContent || "").trim().toLowerCase() === ${JSON.stringify(view)}); b?.click(); return !!b; })()`);
}
// Scroll eagerly: the first frame after mount, before anything has settled.
const eagerScroll = await evaluate(`(async () => {
  const box = document.querySelector(".timeline-scroll");
  if (!box) return "no-scroller";
  const t = []; let last = performance.now();
  for (let i = 0; i < 6; i++) {
    box.scrollTop += 600;
    await new Promise((r) => requestAnimationFrame(r));
    const now = performance.now(); t.push(+(now - last).toFixed(0)); last = now;
  }
  return JSON.stringify(t);
})()`);
console.log("EAGER", label, eagerScroll);
// Settle: two animation frames, the same condition the CDP counter was read at.
await evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`);
await sleep(400);
const settledScroll = await evaluate(`(async () => {
  const box = document.querySelector(".timeline-scroll");
  if (!box) return "no-scroller";
  const t = []; let last = performance.now();
  for (let i = 0; i < 6; i++) {
    box.scrollTop += 600;
    await new Promise((r) => requestAnimationFrame(r));
    const now = performance.now(); t.push(+(now - last).toFixed(0)); last = now;
  }
  return JSON.stringify(t);
})()`);
console.log("SETTLED", label, settledScroll);
const row = await evaluate(`JSON.stringify({
  openedMs: ${Date.now()} - ${t0},
  title: document.querySelector(".trace-title")?.textContent ?? "",
  elements: document.getElementsByTagName("*").length,
  allNodes: (() => { const w = document.createTreeWalker(document, NodeFilter.SHOW_ALL); let n = 0; while (w.nextNode()) n++; return n; })(),
  drawnRows: document.querySelectorAll(".timeline-row").length,
  markupBytes: document.body.innerHTML.length
})`);
console.log("ELEMENTS", label, row);
if (out) writeFileSync(out, row + "\n");
ws.close(); chrome.kill("SIGKILL"); process.exit(0);

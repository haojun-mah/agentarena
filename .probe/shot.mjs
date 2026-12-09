// Screenshot the timeline after opening a run, for a visual check that the
// windowed rows are still laid out (spacer + absolute rows) as the old grid was.
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = "/home/haojunsecondbrain/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome";
const url = process.argv[2] ?? "http://127.0.0.1:4601/";
const label = process.argv[3] ?? "ctl2k";
const out = process.argv[4] ?? "/tmp/timeline.png";
const view = process.argv[5] ?? "timeline";
const scrollTop = Number(process.argv[6] ?? "0");
const profile = mkdtempSync(join(tmpdir(), "arena-shot-"));
const port = 9500 + Math.floor(Math.random() * 200);
const chrome = spawn(CHROME, ["--headless=new", "--disable-gpu", "--no-sandbox", "--no-first-run", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--window-size=1400,900", "about:blank"], { stdio: "ignore" });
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
await send("Page.navigate", { url });
for (let i = 0; i < 200; i++) { if (await evaluate(`[...document.querySelectorAll(".list-item-title")].some(e => e.textContent === ${JSON.stringify(label)})`).catch(() => false)) break; await sleep(100); }
await evaluate(`(() => { const hit = [...document.querySelectorAll(".list-item")].find(el => el.querySelector(".list-item-title")?.textContent === ${JSON.stringify(label)}); hit?.click(); return !!hit; })()`);
for (let i = 0; i < 100; i++) { if ((await evaluate(`document.querySelector(".trace-title")?.textContent ?? ""`).catch(() => "")) === label) break; await sleep(100); }
if (view !== "timeline") {
  await evaluate(`(() => { const b = [...document.querySelectorAll("button, .tab, [role=tab]")].find(el => (el.textContent || "").trim().toLowerCase() === ${JSON.stringify(view)}); b?.click(); return !!b; })()`);
}
await sleep(700);
if (scrollTop) await evaluate(`(async () => { const box = document.querySelector(".timeline-scroll"); box.scrollTop = ${scrollTop}; await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); return box.scrollTop; })()`);
await sleep(400);
const shot = await send("Page.captureScreenshot", { format: "png" });
writeFileSync(out, Buffer.from(shot.data, "base64"));
console.log("wrote", out, "rows", await evaluate(`document.querySelectorAll(".timeline-row").length`), "firstTop", await evaluate(`document.querySelector(".timeline-row")?.style.top ?? null`), "scrolledTo", await evaluate(`document.querySelector(".timeline-scroll")?.scrollTop ?? null`));
ws.close(); chrome.kill("SIGKILL"); process.exit(0);

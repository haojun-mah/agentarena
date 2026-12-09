// Measure the real viewer in a real Chrome, through the DevTools protocol.
//
//   node .probe/browser-cost.mjs <url> <runLabel> [deadlineSeconds]
//
// Every step has a deadline and reports what it got, so a page that cannot
// finish rendering reports "stuck" with the phase it reached instead of hanging
// the harness. Uses only Node's built-in WebSocket (no repo dependency).
//
// Phases reported: shell (app mounted), rowMarkup (timeline rows in the DOM),
// settle (two animation frames after the rows exist), scrollFrames (frame
// latency while scrolling, which is what a person feels).
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = "/home/haojunsecondbrain/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome";
const url = process.argv[2] ?? "http://127.0.0.1:4601/";
const runLabel = process.argv[3] ?? null;
const deadlineS = Number(process.argv[4] ?? 300);

const profile = mkdtempSync(join(tmpdir(), "arena-probe-"));
const port = 9223 + Math.floor(Math.random() * 200);
const chrome = spawn(
  CHROME,
  [
    "--headless=new",
    "--disable-gpu",
    "--no-sandbox",
    "--no-first-run",
    "--disable-extensions",
    "--disable-dev-shm-usage",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    "--enable-precise-memory-info",
    "--window-size=1400,900",
    "about:blank",
  ],
  { stdio: "ignore" },
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pageTarget() {
  for (let i = 0; i < 120; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find((t) => t.type === "page");
      if (page) return page;
    } catch {
      /* not up yet */
    }
    await sleep(100);
  }
  throw new Error("chrome did not expose a page target");
}

const page = await pageTarget();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = reject;
});

let nextId = 1;
const pending = new Map();
ws.onmessage = (event) => {
  const msg = JSON.parse(event.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(JSON.stringify(msg.error)));
    else resolve(msg.result);
  }
};

function send(method, params = {}) {
  const id = nextId++;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}

/** Evaluate, with a deadline: a page stuck in layout can never answer. */
function evaluate(expression, timeoutMs = 30000) {
  const work = send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }).then(
    (res) => {
      if (res.exceptionDetails) throw new Error(String(res.exceptionDetails.text ?? "").slice(0, 300));
      return res.result.value;
    },
  );
  return Promise.race([work, sleep(timeoutMs).then(() => Promise.reject(new Error("eval-timeout")))]);
}

await send("Page.enable");
await send("Runtime.enable");
await send("Performance.enable");

const t0 = Date.now();
const now = () => Date.now() - t0;
const report = { url, runLabel, deadlineS, phases: {}, stuckAt: null };
const hardStop = t0 + deadlineS * 1000;

await send("Page.navigate", { url });

await (async () => {
  for (let i = 0; i < 200; i++) {
    if (await evaluate(`!!document.querySelector(".app")`, 3000).catch(() => false)) return;
    await sleep(100);
  }
})();
report.phases.shellMs = now();

// Run bootstrap opens the newest run by itself, but the sidebar click is what a
// person does, so do both and record what the page actually opened.
if (runLabel) {
  report.clicked = await evaluate(
    `(() => {
      const hits = [...document.querySelectorAll(".list *")].filter((el) =>
        (el.textContent || "").includes(${JSON.stringify(runLabel)}));
      if (!hits.length) return "not-found";
      hits[0].click();
      return "clicked";
    })()`,
    15000,
  ).catch((e) => `error:${e.message}`);
}
report.autoOpened = await evaluate(`(document.querySelector(".trace-title")?.textContent ?? "")`, 15000).catch(
  (e) => `error:${e.message}`,
);

// Phase 1: the rows exist in the DOM. This is React building 140k elements.
let rowResult = null;
while (Date.now() < hardStop) {
  rowResult = await evaluate(`document.querySelectorAll(".timeline-row").length`, 60000).catch((e) => e.message);
  if (typeof rowResult === "number" && rowResult > 0) break;
  if (rowResult === "eval-timeout") continue;
  await sleep(200);
}
report.phases.rowMarkupMs = typeof rowResult === "number" ? now() : null;
report.rowsInDom = typeof rowResult === "number" ? rowResult : null;
if (typeof rowResult !== "number") {
  report.stuckAt = "row-markup";
  console.log(JSON.stringify(report, null, 2));
  ws.close();
  chrome.kill("SIGKILL");
  process.exit(0);
}

// Phase 2: layout and paint settle (two frames after the rows exist).
const settle = await Promise.race([
  evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`, 60000),
  sleep(Math.max(1000, hardStop - Date.now())).then(() => null),
]).catch(() => null);
report.phases.settleMs = settle ? now() : null;
if (!settle) report.stuckAt = "layout-or-paint";

// Phase 3: what a person feels. Ten frames while scrolling the timeline, and the
// scroll extent that made them expensive.
const scrollProbe = await Promise.race([
  evaluate(
    `(async () => {
      const box = document.querySelector(".timeline");
      const frames = [];
      const start = performance.now();
      for (let i = 0; i < 10; i++) {
        box.scrollTop += 600;
        await new Promise((r) => requestAnimationFrame(r));
        frames.push(Math.round(performance.now() - start));
      }
      const deltas = frames.map((v, i) => v - (i === 0 ? 0 : frames[i - 1]));
      return {
        scrollHeight: box.scrollHeight,
        clientHeight: box.clientHeight,
        frameMs: deltas,
        worstFrameMs: Math.max(...deltas),
        medianFrameMs: [...deltas].sort((a, b) => a - b)[Math.floor(deltas.length / 2)],
      };
    })()`,
    60000,
  ),
  sleep(Math.max(1000, hardStop - Date.now())).then(() => null),
]).catch((e) => ({ error: e.message }));
report.scroll = scrollProbe;

report.dom = await evaluate(
  `(() => ({
    domNodes: document.getElementsByTagName("*").length,
    timelineRows: document.querySelectorAll(".timeline-row").length,
    gridlines: document.querySelectorAll(".timeline-gridline").length,
    bars: document.querySelectorAll(".timeline-bar").length,
    htmlBytes: document.documentElement.outerHTML.length,
    heapUsedMb: Math.round((performance.memory?.usedJSHeapSize ?? 0) / 1048576),
    totalHeapMb: Math.round((performance.memory?.totalJSHeapSize ?? 0) / 1048576),
    navDomContentLoaded: Math.round(performance.getEntriesByType("navigation")[0]?.domContentLoadedEventEnd ?? 0),
    paint: performance.getEntriesByType("paint").map((p) => [p.name, Math.round(p.startTime)]),
    longTasks: (performance.getEntriesByType("longtask") || []).length,
  }))()`,
  20000,
).catch((e) => ({ error: e.message }));

const perf = await send("Performance.getMetrics").catch(() => ({ metrics: [] }));
const pick = (name) => perf.metrics.find((m) => m.name === name)?.value ?? null;
report.cdp = {
  nodes: pick("Nodes"),
  layoutCount: pick("LayoutCount"),
  recalcStyleCount: pick("RecalcStyleCount"),
  jsHeapUsedMb: pick("JSHeapUsedSize") ? Math.round(pick("JSHeapUsedSize") / 1048576) : null,
  taskDurationS: pick("TaskDuration") ? +pick("TaskDuration").toFixed(1) : null,
};
report.totalMs = now();

console.log(JSON.stringify(report, null, 2));
ws.close();
chrome.kill("SIGKILL");
try {
  rmSync(profile, { recursive: true, force: true });
} catch {
  /* best effort */
}
process.exit(0);

// Scaling curve of the real timeline in a real Chrome.
//
//   node .probe/browser-scale.mjs <url> <label1,label2,...> [perRunDeadlineS]
//
// One browser, several runs opened in turn the way a person opens them, so the
// per-run numbers are comparable. For each run reports: time to the first
// timeline row in the DOM (React building the rows), time to settle (layout and
// paint), DOM node count, heap, and scroll frame latency. A run whose renderer
// dies is reported as crashed with the peak it reached — that is a result, not a
// harness failure.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = "/home/haojunsecondbrain/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome";
const url = process.argv[2] ?? "http://127.0.0.1:4601/";
const labels = (process.argv[3] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const perRunS = Number(process.argv[4] ?? 90);
// label -> expected span count, so "rows are on screen" means this run's rows.
const EXPECT = { ctl2k: 2000, ctl5k: 5000, ctl10k: 10000, ctl20k: 20000, ctl40k: 40000, ctl70k: 70000, "big 140k": 140000, big140k: 140000 };

const profile = mkdtempSync(join(tmpdir(), "arena-scale-"));
const port = 9700 + Math.floor(Math.random() * 200);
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
  for (let i = 0; i < 150; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find((t) => t.type === "page");
      if (page) return page;
    } catch {
      /* not up */
    }
    await sleep(100);
  }
  throw new Error("no page target");
}

let page = await pageTarget();
let ws;
let nextId = 1;
let pending = new Map();
let crashed = null;

async function attach() {
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });
  pending = new Map();
  nextId = 1;
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.method === "Inspector.targetCrashed") crashed = "crashed";
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  };
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Performance.enable");
  await send("Inspector.enable").catch(() => {});
}

function send(method, params = {}, timeoutMs = 5000) {
  const id = nextId++;
  ws.send(JSON.stringify({ id, method, params }));
  const work = new Promise((res, rej) => pending.set(id, { resolve: res, reject: rej }));
  return Promise.race([work, sleep(timeoutMs).then(() => Promise.reject(new Error("cdp-timeout")))]);
}

function evaluate(expression, timeoutMs = 10000) {
  return send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, timeoutMs)
    .then((res) => {
      if (res.exceptionDetails) throw new Error(String(res.exceptionDetails.text ?? "").slice(0, 200));
      return res.result.value;
    })
    .catch((e) => {
      if (e.message === "cdp-timeout") throw e;
      throw new Error(`page-error: ${e.message.slice(0, 200)}`);
    });
}

await attach();

const results = [];
for (const label of labels) {
  crashed = null;
  const expectSpans = EXPECT[label] ?? null;
  // Fresh navigation per run so the numbers are not polluted by the previous run.
  const t0 = Date.now();
  const row = { label, url };
  await send("Page.navigate", { url });
  for (let i = 0; i < 200; i++) {
    if (await evaluate(`!!document.querySelector(".app")`, 4000).catch(() => false)) break;
    await sleep(100);
  }
  row.shellMs = Date.now() - t0;

  // The run list is filled by bootstrap() AFTER the app shell mounts, so waiting
  // on `.app` alone would click an empty sidebar and silently measure whichever
  // run bootstrap opened by itself.
  for (let i = 0; i < 300; i++) {
    const n = await evaluate(`document.querySelectorAll(".list-item").length`, 4000).catch(() => 0);
    if (typeof n === "number" && n >= 2) break;
    await sleep(100);
  }
  // Wait for the sidebar to be populated: bootstrap() fetches the run list
  // asynchronously and with a large run stored this takes most of a second, so
  // clicking before it lands measures whichever run auto-opened instead.
  for (let i = 0; i < 400; i++) {
    const ready = await evaluate(
      `[...document.querySelectorAll(".list-item-title")].some((el) => (el.textContent || "").includes(${JSON.stringify(label)}))`,
      4000,
    ).catch(() => false);
    if (ready) break;
    await sleep(150);
  }
  const clicked = await evaluate(
    `(() => {
      const hits = [...document.querySelectorAll(".list-item")].filter((el) =>
        (el.querySelector(".list-item-title")?.textContent || "") === ${JSON.stringify(label)});
      if (!hits.length) return "not-found";
      hits[0].click();
      return "clicked";
    })()`,
    8000,
  ).catch(() => "not-found");
  row.clicked = clicked;
  const tClick = Date.now();
  // bootstrap() opens a run by itself, so a click alone proves nothing: wait
  // until the title is the run we asked for before timing anything. Otherwise a
  // smaller run's rows get counted as this one's.
  for (let i = 0; i < 400; i++) {
    const title = await evaluate(`document.querySelector(".trace-title")?.textContent ?? ""`, 4000).catch(() => null);
    if (title === label) {
      row.openedTitle = title;
      row.titleSwapMs = Date.now() - tClick;
      break;
    }
    if (crashed) break;
    await sleep(100);
  }

  // Wait for THIS run's timeline to be on screen. Once the rows are windowed
  // there is no "one row per span" to count, so the identity check is the trace
  // name plus a non-empty row list, and the row count is reported as drawn.
  const deadline = tClick + perRunS * 1000;
  let drawn = null;
  let spacer = null;
  let peakNodes = 0;
  while (Date.now() < deadline) {
    const perf = await send("Performance.getMetrics", {}, 4000).catch(() => null);
    const nodes = perf?.metrics.find((m) => m.name === "Nodes")?.value ?? null;
    if (typeof nodes === "number") peakNodes = Math.max(peakNodes, nodes);
    if (crashed) break;
    const state = await send(
      "Runtime.evaluate",
      {
        expression: `(() => {
          const rows = document.querySelectorAll(".timeline-row").length;
          const box = document.querySelector(".timeline-scroll");
          const spacer = document.querySelector(".timeline-spacer");
          return {
            rows,
            spacer: spacer ? Math.round(spacer.getBoundingClientRect().height) : null,
            title: document.querySelector(".trace-title")?.textContent ?? "",
            scrollHeight: box ? box.scrollHeight : null,
            clientHeight: box ? box.clientHeight : null,
          };
        })()`,
        returnByValue: true,
      },
      2000,
    )
      .then((r) => r.result?.value)
      .catch(() => null);
    if (state && state.title === label && typeof state.rows === "number") {
      drawn = state.rows;
      spacer = state.spacer;
      row.rowsAtMs = Date.now() - tClick;
      row.scrollHeight = state.scrollHeight;
      row.clientHeight = state.clientHeight;
      if (drawn > 0 && spacer !== null) break;
    }
    await sleep(250);
  }
  row.drawnRows = drawn;
  row.spacerPx = spacer;
  row.peakNodes = peakNodes;
  row.crashed = crashed;

  if (drawn && drawn > 0) {
    const settled = await Promise.race([
      evaluate(
        `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`,
        Math.max(2000, deadline - Date.now()),
      ),
      sleep(Math.max(2000, deadline - Date.now())).then(() => null),
    ]).catch(() => null);
    row.settleMs = settled ? Date.now() - tClick : null;

    const perf = await send("Performance.getMetrics", {}, 5000).catch(() => null);
    const get = (n) => perf?.metrics.find((m) => m.name === n)?.value ?? null;
    row.domNodes = get("Nodes");
    row.jsHeapMb = get("JSHeapUsedSize") ? Math.round(get("JSHeapUsedSize") / 1048576) : null;
    row.layoutCount = get("LayoutCount");
    row.taskDurationS = get("TaskDuration") ? +get("TaskDuration").toFixed(2) : null;

    // The scroller moved inside the component (`.timeline-scroll`), so the probe
    // scrolls that element and re-measures the drawn rows after each step: with
    // windowing the row count must stay flat while the offsets change.
    row.scroll = await evaluate(
      `(async () => {
        const box = document.querySelector(".timeline-scroll");
        const deltas = [];
        const rowCounts = [];
        let prev = performance.now();
        for (let i = 0; i < 8; i++) {
          box.scrollTop += 900;
          await new Promise((r) => requestAnimationFrame(r));
          const t = performance.now();
          deltas.push(Math.round(t - prev));
          prev = t;
          rowCounts.push(document.querySelectorAll(".timeline-row").length);
        }
        return {
          scrollHeight: box.scrollHeight,
          clientHeight: box.clientHeight,
          worstFrameMs: Math.max(...deltas),
          medianFrameMs: [...deltas].sort((a, b) => a - b)[4],
          rowCounts,
          maxRowsWhileScrolling: Math.max(...rowCounts),
        };
      })()`,
      25000,
    ).catch((e) => ({ error: e.message }));

    row.htmlBytes = await evaluate(`document.documentElement.outerHTML.length`, 15000).catch(() => null);
  }
  results.push(row);
  console.log("ROW", JSON.stringify(row));

  // A crashed renderer needs a new target and a re-attach.
  if (crashed) {
    ws.close();
    await sleep(1000);
    page = await pageTarget();
    await attach();
  }
}

console.log("RESULTS", JSON.stringify(results, null, 2));
ws.close();
chrome.kill("SIGKILL");
try {
  rmSync(profile, { recursive: true, force: true });
} catch {
  /* best effort */
}
process.exit(0);

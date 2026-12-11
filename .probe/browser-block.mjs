// Measure how long a real Chrome stays unresponsive while opening a big trace.
//
//   node .probe/browser-block.mjs <url> <runLabel> <seconds>
//
// Renderer-side evaluate stops answering the moment React starts building
// hundreds of thousands of rows, so this polls `Performance.getMetrics`, which
// the BROWSER process answers even while the renderer is blocked. That gives an
// honest timeline of DOM growth, heap, and whether the tab ever painted, plus
// the first moment the renderer answers a trivial evaluate again (= when the tab
// is usable again). A crashed renderer is reported as such, not as a hang.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = "/home/haojunsecondbrain/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome";
const url = process.argv[2] ?? "http://127.0.0.1:4601/";
const runLabel = process.argv[3] ?? null;
const budgetS = Number(process.argv[4] ?? 120);

const profile = mkdtempSync(join(tmpdir(), "arena-block-"));
const port = 9500 + Math.floor(Math.random() * 200);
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
      /* not up yet */
    }
    await sleep(100);
  }
  throw new Error("no page target");
}

const page = await pageTarget();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => {
  ws.onopen = res;
  ws.onerror = rej;
});

let nextId = 1;
const pending = new Map();
let rendererGone = null;
ws.onmessage = (event) => {
  const msg = JSON.parse(event.data);
  if (msg.method === "Inspector.targetCrashed") rendererGone = "crashed";
  if (msg.method === "Inspector.detached") rendererGone = `detached:${msg.params?.reason ?? ""}`;
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(JSON.stringify(msg.error)));
    else resolve(msg.result);
  }
};
function send(method, params = {}, timeoutMs = 5000) {
  const id = nextId++;
  ws.send(JSON.stringify({ id, method, params }));
  const work = new Promise((res, rej) => pending.set(id, { resolve: res, reject: rej }));
  return Promise.race([work, sleep(timeoutMs).then(() => Promise.reject(new Error("cdp-timeout")))]);
}

await send("Page.enable");
await send("Runtime.enable");
await send("Performance.enable");
await send("Inspector.enable").catch(() => {});

const t0 = Date.now();
const now = () => Date.now() - t0;
const samples = [];
await send("Page.navigate", { url });

let lastNodes = -1;
let stableSince = null;
let firstAnswerMs = null;
let rowsSeen = null;

while (now() < budgetS * 1000) {
  // Browser-process metrics: always answer, even while the renderer is stuck.
  const perf = await send("Performance.getMetrics", {}, 4000).catch(() => null);
  const get = (n) => perf?.metrics.find((m) => m.name === n)?.value ?? null;
  const nodes = get("Nodes");
  const sample = {
    tMs: now(),
    nodes,
    jsHeapMb: get("JSHeapUsedSize") ? Math.round(get("JSHeapUsedSize") / 1048576) : null,
    layouts: get("LayoutCount"),
    recalc: get("RecalcStyleCount"),
  };
  samples.push(sample);

  if (nodes !== null && nodes !== lastNodes) {
    lastNodes = nodes;
    stableSince = now();
  }

  // Is the renderer able to answer a trivial evaluate yet?
  if (firstAnswerMs === null) {
    const answer = await send(
      "Runtime.evaluate",
      { expression: `document.querySelectorAll(".timeline-row").length`, returnByValue: true },
      2000,
    )
      .then((r) => ({ ok: true, v: r.result?.value }))
      .catch(() => ({ ok: false }));
    if (answer.ok) {
      firstAnswerMs = now();
      rowsSeen = answer.v;
      if (typeof answer.v === "number" && answer.v > 0) break;
    }
  }

  if (rendererGone) break;
  await sleep(500);
}

// Did the tab ever paint? A screenshot from the browser process answers that.
const shot = await send("Page.captureScreenshot", { format: "png" }, 20000)
  .then((r) => ({ ok: true, bytes: Math.round((r.data?.length ?? 0) * 0.75) }))
  .catch((e) => ({ ok: false, error: e.message }));

const peak = samples.reduce((a, s) => (s.nodes ?? 0) > (a.nodes ?? 0) ? s : a, samples[0] ?? {});
const firstNonTrivial = samples.find((s) => (s.nodes ?? 0) > 40) ?? null;

console.log(
  JSON.stringify(
    {
      url,
      runLabel,
      budgetS,
      rendererGone,
      rendererFirstAnswerMs: firstAnswerMs,
      rowsSeen,
      domFirstGrewMs: firstNonTrivial?.tMs ?? null,
      peakNodes: peak.nodes ?? null,
      peakHeapMb: samples.reduce((a, s) => Math.max(a, s.jsHeapMb ?? 0), 0),
      nodesAtEnd: samples.at(-1)?.nodes ?? null,
      domStillGrowingAtEnd: stableSince === null ? null : now() - stableSince < 1500,
      layouts: samples.at(-1)?.layouts ?? null,
      recalcStyle: samples.at(-1)?.recalc ?? null,
      paint: shot,
      totalMs: now(),
      samples: samples.length > 40 ? [...samples.slice(0, 6), { gapSamples: samples.length - 12 }, ...samples.slice(-6)] : samples,
    },
    null,
    2,
  ),
);

ws.close();
chrome.kill("SIGKILL");
try {
  rmSync(profile, { recursive: true, force: true });
} catch {
  /* best effort */
}
process.exit(0);

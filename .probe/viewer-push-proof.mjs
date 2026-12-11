// Read the pushed run in the real viewer: is it in the sidebar, does clicking
// it render its spans, and does the error span survive all the way to the DOM.
//
//   node .probe/viewer-push-proof.mjs <url> <run name> <span title>...
//
// Prints one PROBE line: {title, bodyText, items, clickedBody, spanTitles,
// errorText}. The assertion lives in scripts/prove-push.mjs, so this stays a
// dumb reader of the page.
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = "/home/haojunsecondbrain/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome";
const label = "pinned";
const profile = mkdtempSync(join(tmpdir(), "push-proof-"));
const port = 9950 + Math.floor(Math.random() * 50);
const chrome = spawn(CHROME, [
  "--headless=new", "--disable-gpu", "--no-sandbox", "--no-first-run",
  `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
  "--window-size=1400,900", "about:blank",
], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let page;
for (let i = 0; i < 150 && !page; i += 1) {
  try {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    page = list.find((t) => t.type === "page");
  } catch {}
  if (!page) await sleep(100);
}
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let id = 1;
const pending = new Map();
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) {
    const p = pending.get(m.id);
    pending.delete(m.id);
    m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result);
  }
  if (m.method === "Runtime.exceptionThrown") {
    console.log("EXC", String(m.params.exceptionDetails?.exception?.description ?? m.params.exceptionDetails?.text).slice(0, 400));
  }
};
const send = (method, params = {}) => {
  const i = id++;
  ws.send(JSON.stringify({ id: i, method, params }));
  return new Promise((resolve, reject) => pending.set(i, { resolve, reject }));
};
const evaluate = async (expression) => {
  const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  return r.result.value;
};

await send("Page.enable");
await send("Runtime.enable");
await send("Page.navigate", { url: process.argv[2] ?? "http://127.0.0.1:4601/" });
await sleep(3500);

const runName = process.argv[3] ?? "";
const before = await evaluate(`JSON.stringify({
  title: document.title,
  bodyText: document.body.innerText.length,
  items: [...document.querySelectorAll(".list-item-title")].map((e) => e.textContent),
})`);
const listed = JSON.parse(before);

// Click the sidebar row for the pushed run, the way a human would.
const clicked = await evaluate(`(() => {
  const rows = [...document.querySelectorAll(".list-item")];
  const row = rows.find((r) => r.innerText.includes(${JSON.stringify(runName)}));
  if (!row) return false;
  row.click();
  return true;
})()`);
await sleep(2500);

// The viewer opens on the graph; the timeline is where spans become rows, so
// click that tab the way a human would before reading them.
const switched = await evaluate(`(() => {
  const button = [...document.querySelectorAll(".segmented button")].find((b) => b.textContent.trim() === "timeline");
  if (!button) return false;
  button.click();
  return true;
})()`);
await sleep(1500);

// Select the failed tool span: its message lives in the detail panel, not the row.
const selected = await evaluate(`(() => {
  const row = [...document.querySelectorAll(".timeline-row")]
    .find((r) => r.querySelector(".timeline-label-text")?.textContent.includes("grep"));
  if (!row) return false;
  row.click();
  return true;
})()`);
await sleep(1500);

const after = await evaluate(`JSON.stringify({
  bodyText: document.body.innerText.length,
  clickedBody: document.body.innerText.slice(0, 4000),
  spanTitles: [...document.querySelectorAll(".timeline-label-text")].map((e) => e.textContent).slice(0, 40),
})`);
const rendered = JSON.parse(after);

console.log("PROBE", label, JSON.stringify({
  title: listed.title,
  bodyText: listed.bodyText,
  items: listed.items,
  clicked,
  switched,
  selected,
  clickedBody: rendered.clickedBody,
  spanTitles: rendered.spanTitles,
  errorText: /grep exited 2|No such file/.test(rendered.clickedBody),
}));
ws.close();
chrome.kill("SIGKILL");
process.exit(0);

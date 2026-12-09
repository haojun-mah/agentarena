// Boots the built viewer in a real Chrome and reports what the page became:
// body text length, the sidebar's run titles, and any uncaught exception.
//
//   node .probe/viewer-boot.mjs <url> [label]
//
// Written for iteration 20: a run file on disk without `totals` is served as a
// Trace, the viewer dereferences trace.totals.durationMs during render, and with
// no error boundary the whole app unmounts — the page ends up empty, which this
// reports as bodyText 0 with the exception that did it.
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const CHROME = "/home/haojunsecondbrain/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome";
const profile = mkdtempSync(join(tmpdir(), "dump-"));
const port = 9900 + Math.floor(Math.random()*50);
const chrome = spawn(CHROME, ["--headless=new","--disable-gpu","--no-sandbox","--no-first-run",`--remote-debugging-port=${port}`,`--user-data-dir=${profile}`,"--window-size=1400,900","about:blank"], {stdio:"ignore"});
const sleep = ms => new Promise(r=>setTimeout(r,ms));
let page;
for (let i=0;i<150;i++){ try { const l = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); page=l.find(t=>t.type==="page"); if(page) break; } catch {} await sleep(100); }
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res,rej)=>{ws.onopen=res;ws.onerror=rej;});
let id=1; const pend=new Map();
ws.onmessage=e=>{const m=JSON.parse(e.data); if(m.id&&pend.has(m.id)){const p=pend.get(m.id);pend.delete(m.id);m.error?p.reject(new Error(JSON.stringify(m.error))):p.resolve(m.result);}};
const send=(method,params={})=>{const i=id++;ws.send(JSON.stringify({id:i,method,params}));return new Promise((resolve,reject)=>pend.set(i,{resolve,reject}));};
await send("Page.enable"); await send("Runtime.enable"); await send("Log.enable");
ws.addEventListener("message", e=>{const m=JSON.parse(e.data); if(m.method==="Runtime.consoleAPICalled") console.log("CONSOLE", m.params.type, JSON.stringify(m.params.args?.map(a=>a.value ?? a.description).slice(0,3))); if(m.method==="Runtime.exceptionThrown") console.log("EXC", JSON.stringify(m.params.exceptionDetails?.exception?.description ?? m.params.exceptionDetails?.text).slice(0,600));});
const url = process.argv[2] ?? "http://127.0.0.1:4601/";
const label = process.argv[3] ?? "no label";
await send("Page.navigate",{url});
await sleep(4000);
const r = await send("Runtime.evaluate",{expression:`JSON.stringify({title:document.title, bodyText:document.body.innerText.length, body:document.body.innerText.slice(0,300), items:[...document.querySelectorAll(".list-item-title")].map(e=>e.textContent), htmlBytes:document.body.innerHTML.length})`,returnByValue:true});
console.log("PROBE", label, r.result.value);
ws.close(); chrome.kill("SIGKILL");
process.exit(0);

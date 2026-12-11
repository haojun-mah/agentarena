import { adaptSession } from "../packages/pi-trace/dist/adapt.js";
// Synthetic pi v3 session: every assistant message replies to the previous one,
// i.e. exactly the chain shape real pi sessions have (probe4 showed max depth 1142).
function session(n) {
  const entries = [{ type: "header", version: 3, id: "sess", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/tmp/x" }];
  let prev = null;
  for (let i = 0; i < n; i++) {
    const id = `m${i}`;
    entries.push({
      type: i % 2 === 0 ? "message" : "toolResult",
      id, parentId: prev, timestamp: new Date(1700000000000 + i * 10).toISOString(),
      message: i % 2 === 0
        ? { role: "assistant", content: [{ type: "text", text: `answer ${i}` }], usage: { input: 10, output: 5 } }
        : { role: "toolResult", toolCallId: `t${i}`, content: [{ type: "text", text: `result ${i}` }] },
    });
    prev = id;
  }
  return { header: entries[0], entries, badLines: 0 };
}
for (const n of [2000, 4000, 8000]) {
  const raw = session(n);
  const t0 = process.hrtime.bigint();
  const { trace } = adaptSession(raw, { file: "synthetic.jsonl" });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log(`n=${n} adapt ${ms.toFixed(1)}ms spans=${trace.spans.length}`);
}

// Iteration 15 probe: where does the model driver put the prompt, and what does
// the caller get when a child process cannot be started?
//
// A research node's prompt is the goal plus the accumulated findings, so it
// grows every round. The driver builds `pi -p "<entire prompt>"`, i.e. the
// prompt is ONE argv entry, and Linux caps a single argv entry at 32 pages
// (131072 bytes). This probe records both halves of that defect: the argv
// placement, and the failure the caller sees when the entry is too big.
import { mkdtemp, writeFile, chmod, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { piModelDriver, ketchSearchDriver } from "../packages/arena/src/drivers.ts";

const dir = await mkdtemp(join(tmpdir(), "agentarena-probe14-"));
const argvFile = join(dir, "argv.txt");
const script = join(dir, "cat-with-argv.sh");
// A stand-in for `pi`: records the argv it was handed, then echoes its stdin.
await writeFile(script, `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(argvFile)}\nexec cat\n`);
await chmod(script, 0o755);

const prompt = "PROMPT-BODY";
const out = await piModelDriver({ command: script }).complete({ prompt });
const argv = (await readFile(argvFile, "utf8")).trim().split("\n");
console.log("argv entries:", JSON.stringify(argv));
console.log("prompt travels in argv:", argv.includes(prompt));
console.log("returned text:", JSON.stringify(out.text));

for (const size of [130_000, 140_000, 200_000]) {
  try {
    const result = await piModelDriver({ command: script }).complete({ prompt: "x".repeat(size) });
    console.log(`${size} chars -> ok, echoed ${result.text.length}`);
  } catch (error) {
    console.log(`${size} chars -> threw ${JSON.stringify(String(error.message).slice(0, 80))}`);
  }
}

for (const [label, fn] of [
  ["missing model binary", () => piModelDriver({ command: "agentarena-no-such-binary" }).complete({ prompt: "hi" })],
  ["missing search binary", () => ketchSearchDriver({ command: "agentarena-no-such-binary" }).search({ query: "q", limit: 1 })],
]) {
  try {
    await fn();
  } catch (error) {
    console.log(`${label} -> ${JSON.stringify(String(error.message).slice(0, 90))}`);
  }
}

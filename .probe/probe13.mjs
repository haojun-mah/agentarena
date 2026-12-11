import { piModelDriver, ketchSearchDriver } from "../packages/arena/src/drivers.ts";

// What the caller actually receives in each failure mode (run against the FIXED tree;
// the pre-fix messages are quoted in ITERATION-LOG.md, iteration 15).
const cases = [
  ["cat as the model command", () => piModelDriver({ command: "cat" }).complete({ prompt: "hello" })],
  ["a 140 KB prompt", () => piModelDriver({ command: "/bin/true" }).complete({ prompt: "x".repeat(140_000) })],
  ["a command that does not exist", () => piModelDriver({ command: "agentarena-no-such-binary" }).complete({ prompt: "hi" })],
  ["a missing search binary", () => ketchSearchDriver({ command: "agentarena-no-such-binary" }).search({ query: "q", limit: 1 })],
];
for (const [label, fn] of cases) {
  try {
    const out = await fn();
    console.log(label, "-> ok", JSON.stringify(out).slice(0, 60));
  } catch (error) {
    console.log(label, "-> threw", JSON.stringify({ name: error.name, code: error.code, message: String(error.message).slice(0, 90) }));
  }
}

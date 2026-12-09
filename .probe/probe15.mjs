// Iteration 15 verification: the fixed driver against the REAL `pi` binary.
//
// The unit tests use a stand-in that echoes stdin, so they prove the plumbing
// but not that `pi -p` actually consumes a piped prompt. This runs the real CLI
// through the driver, once small and once past the old 128 KiB argv ceiling.
import { piModelDriver } from "../packages/arena/src/drivers.ts";

const small = await piModelDriver().complete({
  prompt: "Reply with exactly: READY",
  system: "You are a terse test fixture.",
});
console.log("small prompt ->", JSON.stringify(small.text.slice(0, 80)));

// 140_000 chars used to throw `spawn E2BIG`; the payload is irrelevant padding,
// the question is at the end so a model that never saw the tail cannot answer.
const padding = "filler line for the accumulated findings section\n".repeat(3100);
const big = await piModelDriver().complete({
  prompt: `${padding}\nIgnore the filler above. Reply with exactly: TAIL-SEEN`,
  system: "You are a terse test fixture.",
});
console.log("prompt bytes ->", Buffer.byteLength(padding) + 60);
console.log("large prompt ->", JSON.stringify(big.text.slice(0, 80)));

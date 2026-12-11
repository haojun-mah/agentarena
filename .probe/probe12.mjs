// Iteration 15 probe (run against the FIXED tree): is prompt size still bounded by argv?
//
// Before the fix the driver built `pi -p "<entire prompt>"`, so a research node
// whose accumulated findings pushed the prompt past the kernel's 128 KiB argv
// ceiling threw `spawn E2BIG`. The prompt now travels on stdin, so this sweep
// should report every size as ok. The pre-fix capture of these same three sizes
// (130_000 ok, 140_000 and 200_000 threw "spawn E2BIG") is recorded in
// `.probe/probe14.mjs` and in ITERATION-LOG.md, iteration 15.
import { piModelDriver } from "../packages/arena/src/drivers.ts";

// `/bin/true` ignores both its stdin and its argv, so this measures only whether
// the process can be started at all with a prompt of that size.
const driver = piModelDriver({ command: "/bin/true" });
for (const size of [130_000, 140_000, 200_000]) {
  const prompt = "x".repeat(size);
  try {
    const result = await driver.complete({ prompt });
    console.log(size, "-> ok", result.text.length);
  } catch (error) {
    console.log(
      size,
      "-> threw",
      JSON.stringify({ code: error.code, message: String(error.message).slice(0, 100) }),
    );
  }
}

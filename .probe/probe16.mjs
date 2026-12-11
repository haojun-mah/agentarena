// Candidate defect: TimelineView spreads every span start/end into Math.min /
// Math.max. A long trace makes that a RangeError (too many arguments), which is
// the same shape as round-1's recursive tree walk. Measure where it breaks.
const sizes = [50_000, 130_000, 200_000];
for (const n of sizes) {
  const starts = Array.from({ length: n }, (_, i) => i);
  try {
    console.log(n, "-> min", Math.min(...starts));
  } catch (error) {
    console.log(n, "-> threw", error.constructor.name + ": " + error.message.slice(0, 60));
  }
}

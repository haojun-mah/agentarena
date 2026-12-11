import { formatDuration, formatTokens, formatBytes, formatOffset, formatCost } from "../apps/viewer/src/lib/format.ts";

const show = (k, v) => console.log(k.padEnd(28), "=>", JSON.stringify(v));
for (const ms of [999, 59_960, 59_999, 60_000, 119_600, 3_599_500, 3_599_999, 86_400_000]) show(`formatDuration(${ms})`, formatDuration(ms));
for (const n of [999, 999_500, 999_999, 1_000_000]) show(`formatTokens(${n})`, formatTokens(n));
for (const n of [1023, 1_048_575, 1_048_576, 1_073_741_823]) show(`formatBytes(${n})`, formatBytes(n));
for (const d of [-1500, -400, 0, 999, 1000]) show(`formatOffset(${d},0)`, formatOffset(d, 0));
show("formatCost(0.004)", formatCost(0.004));

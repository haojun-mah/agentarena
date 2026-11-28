/** Deterministic-ish, short, readable ids. Uniqueness is ensured by the builder. */
export function spanId(prefix = "s"): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${rand}`;
}

export function traceId(): string {
  const rand = Math.random().toString(36).slice(2, 10);
  const rand2 = Math.random().toString(36).slice(2, 10);
  return `t_${rand}${rand2}`;
}

/** Stable id derived from content, so re-ingesting the same file keeps span identity. */
export function stableId(...parts: Array<string | number>): string {
  const input = parts.join("\u0000");
  return `h_${fnv1a(input)}`;
}

function fnv1a(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36).padStart(7, "0");
}

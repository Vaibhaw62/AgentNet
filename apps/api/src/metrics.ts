// Per-isolate timing buckets. Good for local runs and quick checks; use Workers Analytics for fleet-wide numbers.
const buckets = new Map<string, number[]>();

export function record(name: string, ms: number): void {
  const a = buckets.get(name) ?? [];
  a.push(ms);
  if (a.length > 500) a.shift();
  buckets.set(name, a);
}

export async function timed<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const t0 = performance.now();
  try {
    return await fn();
  } finally {
    record(name, performance.now() - t0);
  }
}

export function snapshot(): Record<string, { count: number; p50: number; p95: number; max: number }> {
  const out: Record<string, { count: number; p50: number; p95: number; max: number }> = {};
  for (const [name, arr] of buckets) {
    const s = [...arr].sort((x, y) => x - y);
    const q = (p: number) => Number((s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? 0).toFixed(2));
    out[name] = { count: s.length, p50: q(0.5), p95: q(0.95), max: Number((s[s.length - 1] ?? 0).toFixed(2)) };
  }
  return out;
}

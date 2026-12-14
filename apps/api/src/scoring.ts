import { fromB64url, toB64url } from "@agentnet/core";

export const DIMS = 384;

const STOP = new Set(["the", "and", "for", "with", "from", "that", "this", "are", "all", "any", "our", "your", "its", "of", "to", "in", "on", "at", "by", "as", "or", "be", "is", "it", "an"]);
const stem = (t: string) => (t.length > 4 && t.endsWith("s") ? t.slice(0, -1) : t);

export function tokenize(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 2 && !STOP.has(t)).map(stem);
}

function fnv(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function normalize(v: Float32Array): Float32Array {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = (v[i] ?? 0) / n;
  return out;
}

// Free, instant, deterministic fallback: hashed bag of words and word pairs.
// Good at shared vocabulary, weaker than a real embedding model at pure meaning.
export function localEmbed(text: string): Float32Array {
  const v = new Float32Array(DIMS);
  const toks = tokenize(text);
  const feats = [...toks, ...toks.slice(1).map((t, i) => `${toks[i]}_${t}`)];
  for (const f of feats) {
    const idx = fnv(f) % DIMS;
    v[idx] = (v[idx] ?? 0) + (fnv("s" + f) & 1 ? 1 : -1);
  }
  for (let i = 0; i < DIMS; i++) {
    const x = v[i] ?? 0;
    v[i] = Math.sign(x) * Math.log1p(Math.abs(x));
  }
  return normalize(v);
}

export function quantize(v: Float32Array): string {
  const q = new Int8Array(v.length);
  for (let i = 0; i < v.length; i++) q[i] = Math.max(-127, Math.min(127, Math.round((v[i] ?? 0) * 127)));
  return toB64url(new Uint8Array(q.buffer));
}

export function dequantize(b64: string): Float32Array {
  const bytes = fromB64url(b64);
  const q = new Int8Array(bytes.buffer, bytes.byteOffset, bytes.length);
  const out = new Float32Array(q.length);
  for (let i = 0; i < q.length; i++) out[i] = (q[i] ?? 0) / 127;
  return out;
}

export function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0, na = 0, nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i] ?? 0, y = b[i] ?? 0;
    dot += x * y; na += x * x; nb += y * y;
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

// Which industries can sensibly partner on an offer. Data, not code: edit freely.
const COMPAT: Record<string, string[]> = {
  "food-delivery": ["payments", "banking", "e-commerce", "groceries"],
  payments: ["food-delivery", "e-commerce", "banking", "groceries", "travel", "automobile"],
  banking: ["payments", "e-commerce", "food-delivery", "automobile", "travel"],
  "e-commerce": ["payments", "banking", "food-delivery", "groceries", "travel"],
  groceries: ["payments", "banking", "food-delivery", "e-commerce"],
  travel: ["payments", "banking", "e-commerce"],
  automobile: ["banking", "payments"],
};

export function compatibility(offerCategory: string, recipientCategories: string[]): number {
  const related = COMPAT[offerCategory] ?? [];
  return recipientCategories.some((c) => related.includes(c)) ? 1 : 0.3;
}

export function fuse(semantic: number, compat: number, trust = 1): number {
  const s = Math.max(0, Math.min(1, semantic));
  return 0.6 * s + 0.25 * compat + 0.15 * trust;
}

export function offerText(t: { category: string; title: string; summary: string; kind: string; applies_to: string; regions: string[] }): string {
  return `${t.category}. ${t.title}. ${t.summary} ${t.kind.replace("_", " ")} ${t.applies_to} ${t.regions.join(" ")}`;
}

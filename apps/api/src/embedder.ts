import type { Env } from "./types";
import { DIMS, normalize } from "./scoring";

type AiRunner = { run(model: string, input: unknown): Promise<unknown> };

// GPU embedding via Workers AI. Returns null when the binding is absent, the quota is exhausted, or anything fails,
// and callers then fall back to the free local embedding. The platform never depends on this call succeeding.
export async function gpuEmbed(env: Env, text: string): Promise<Float32Array | null> {
  if (!env.AI) return null;
  try {
    const res = (await (env.AI as unknown as AiRunner).run("@cf/baai/bge-small-en-v1.5", { text: [text] })) as { data?: number[][] };
    const v = res.data?.[0];
    if (!v || v.length !== DIMS) return null;
    return normalize(new Float32Array(v));
  } catch (e) {
    console.error("gpu embed failed, using local fallback", e);
    return null;
  }
}

// Optional precision pass for borderline matches only. Null means "no opinion".
export async function gpuRerank(env: Env, query: string, docs: string[]): Promise<number[] | null> {
  if (!env.AI || docs.length === 0) return null;
  try {
    const res = (await (env.AI as unknown as AiRunner).run("@cf/baai/bge-reranker-base", {
      query,
      contexts: docs.map((text) => ({ text })),
      top_k: docs.length,
    })) as { response?: Array<{ id: number; score: number }> };
    if (!res.response) return null;
    const scores = new Array<number>(docs.length).fill(0);
    for (const r of res.response) scores[r.id] = r.score;
    return scores;
  } catch (e) {
    console.error("gpu rerank failed", e);
    return null;
  }
}

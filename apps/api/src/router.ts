import type { Env } from "./types";
import type { OfferView } from "./offer-do";
import { compatibility, cosine, dequantize, fuse, localEmbed, offerText } from "./scoring";
import { gpuEmbed, gpuRerank } from "./embedder";
import { randomId } from "./lib";
import { timed } from "./metrics";
import { kick } from "./notify";
import { emit } from "./hub";

const MAX_RECIPIENTS = 5;

interface Cand {
  id: string;
  company_name: string;
  categories: string;
  regions: string;
  vec_local: string | null;
  vec_gpu: string | null;
}

// Stage A: cheap structured filter (SQL + region + industry compatibility).
// Stage B: cosine similarity on stored int8 vectors, in memory, no vector database needed at this scale.
// Stage C: GPU reranker, only for scores close to the cut-off. Offline or out of quota, it is simply skipped.
export async function routeOffer(env: Env, view: OfferView): Promise<{ recipients: string[]; source: "gpu" | "local" }> {
  return timed("route", async () => {
    const t = view.terms;
    const text = offerText(t);
    const local = localEmbed(text);
    const gpu = await timed("embed", () => gpuEmbed(env, text));
    const threshold = Number(env.ROUTE_THRESHOLD ?? "0.5");

    const { results } = await env.DB.prepare(
      "SELECT id, company_name, categories, regions, vec_local, vec_gpu FROM agents WHERE status = 'active' AND tier >= 1 AND id != ? LIMIT 2000",
    ).bind(view.owner_id).all<Cand>();

    const scored: Array<{ id: string; name: string; score: number; manifesto?: string }> = [];
    for (const c of results) {
      const regions = JSON.parse(c.regions) as string[];
      if (!regions.some((r) => t.regions.includes(r))) continue; // no shared region
      const compat = compatibility(t.category, JSON.parse(c.categories) as string[]);
      const useGpu = gpu !== null && c.vec_gpu !== null;
      const vec = useGpu ? c.vec_gpu : c.vec_local;
      const sem = vec ? cosine(useGpu ? gpu! : local, dequantize(vec)) : 0;
      scored.push({ id: c.id, name: c.company_name, score: fuse(sem, compat) });
    }

    // Stage C on the borderline band only.
    const band = scored.filter((s) => Math.abs(s.score - threshold) <= 0.1);
    if (gpu !== null && band.length > 0) {
      const { results: docs } = await env.DB.prepare(
        `SELECT id, manifesto FROM agents WHERE id IN (${band.map(() => "?").join(",")})`,
      ).bind(...band.map((b) => b.id)).all<{ id: string; manifesto: string }>();
      const order = band.map((b) => docs.find((d) => d.id === b.id)?.manifesto ?? "");
      const rr = await timed("rerank", () => gpuRerank(env, text, order));
      if (rr) band.forEach((b, i) => { b.score = 0.5 * b.score + 0.5 * Math.max(0, Math.min(1, rr[i] ?? 0)); });
    }

    const picked = scored.filter((s) => s.score >= threshold).sort((a, b) => b.score - a.score).slice(0, MAX_RECIPIENTS);
    const now = Math.floor(Date.now() / 1000);
    const stmts = [];
    for (const p of picked) {
      const exists = await env.DB.prepare("SELECT 1 AS x FROM offer_routes WHERE offer_id = ? AND recipient_id = ?").bind(view.id, p.id).first();
      if (exists) continue; // safe to re-run after a partial failure
      const routeId = randomId("rte");
      stmts.push(
        env.DB.prepare("INSERT INTO offer_routes (id, offer_id, recipient_id, score, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'PROPOSED', ?, ?)")
          .bind(routeId, view.id, p.id, Number(p.score.toFixed(4)), now, now),
        env.DB.prepare("INSERT INTO deliveries (id, route_id, offer_id, recipient_id, kind, version, status, attempts, next_at, created_at) VALUES (?, ?, ?, ?, 'PROPOSAL', ?, 'PENDING', 0, ?, ?)")
          .bind(randomId("dlv"), routeId, view.id, p.id, view.version, now, now),
      );
      emit(env, "route.created", { offer_id: view.id, recipient: p.name, score: Number(p.score.toFixed(3)) });
    }
    if (stmts.length) {
      await env.DB.batch(stmts);
      await kick(env);
    }
    return { recipients: picked.map((p) => p.id), source: gpu ? ("gpu" as const) : ("local" as const) };
  });
}

import { Hono, type Context } from "hono";
import { z } from "zod";
import { HEADER, OFFER_KINDS, OfferTerms, type OriginProof } from "@agentnet/core";
import type { AppEnv, Env } from "../types";
import { authenticate, requireActive } from "../auth";
import { randomId } from "../lib";
import { loadOwner, offerProblems } from "../validate-offer";
import { emit } from "../hub";

export const offers = new Hono<AppEnv>();
offers.use("*", authenticate);

const MAX_BODY = 8192;
const Publish = z.object({ client_ref: z.string().trim().min(1).max(64).optional(), terms: OfferTerms }).strict();
const Amend = z.object({ base_version: z.number().int().positive(), terms: OfferTerms }).strict();
const Ack = z
  .object({
    type: z.enum(["ALIGN_ACK", "COUNTER", "DECLINE", "CHANGE_ACK"]),
    version: z.number().int().positive(),
    delivery_id: z.string().max(80).optional(),
    counter: z.object({ summary: z.string().trim().min(3).max(280), value: z.number().positive().max(1_000_000).optional(), kind: z.enum(OFFER_KINDS).optional() }).strict().optional(),
    reason: z.string().trim().max(140).optional(),
  })
  .strict();

const stub = (env: Env, id: string) => env.OFFER.get(env.OFFER.idFromName(id));

async function parse<T extends z.ZodTypeAny>(text: string, schema: T) {
  if (text.length > MAX_BODY) return { error: "body_too_large" as const, status: 413 as const };
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return { error: "invalid_json" as const, status: 400 as const }; }
  const r = schema.safeParse(raw);
  if (!r.success) return { error: "invalid_body" as const, status: 400 as const, issues: r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) };
  return { data: r.data as z.infer<T> };
}

// The origin's own signed request, kept so recipients can verify the offer without trusting the platform.
function proofOf(c: Context<AppEnv>, body: string): OriginProof {
  const me = c.get("agent");
  const u = new URL(c.req.url);
  return {
    agent_id: me.id, key_id: me.keyId, method: c.req.method, path: u.pathname + u.search, body,
    timestamp: c.req.header(HEADER.timestamp)!, nonce: c.req.header(HEADER.nonce)!,
    digest: c.req.header(HEADER.digest)!, signature: c.req.header(HEADER.signature)!,
  };
}

async function accessFor(env: Env, offerId: string, agentId: string): Promise<"owner" | "recipient" | null> {
  const o = await env.DB.prepare("SELECT owner_id FROM offers WHERE id = ?").bind(offerId).first<{ owner_id: string }>();
  if (!o) return null;
  if (o.owner_id === agentId) return "owner";
  const r = await env.DB.prepare("SELECT 1 AS x FROM offer_routes WHERE offer_id = ? AND recipient_id = ?").bind(offerId, agentId).first();
  return r ? "recipient" : null; // not owner and not recipient looks identical to "does not exist"
}

const doError = (e: unknown): [number, string] | null => {
  const m = String((e as Error)?.message ?? e);
  if (m.includes("version_conflict")) return [409, "version_conflict"];
  if (m.includes("not_amendable")) return [409, "not_amendable"];
  if (m.includes("not_revocable")) return [409, "not_revocable"];
  if (m.includes("cannot_change_start")) return [422, "cannot_change_start"];
  if (m.includes("invalid_window")) return [422, "invalid_window"];
  return null;
};

// ---------- owner: publish, amend, revoke, audit, routes (tier 2 only) ----------
offers.post("/", requireActive(2), async (c) => {
  const me = c.get("agent");
  const body = await c.req.text();
  const p = await parse(body, Publish);
  if ("error" in p) return c.json({ error: p.error, issues: p.issues }, p.status);
  const { client_ref: clientRef, terms } = p.data;

  const owner = await loadOwner(c.env, me.id);
  if (!owner) return c.json({ error: "forbidden" }, 403);
  const now = Math.floor(Date.now() / 1000);
  const problems = await offerProblems(terms, owner, c.env, now);
  if (problems.length) return c.json({ error: "offer_rejected", problems }, 422);

  // Reserve the id (and the idempotency key) in D1 first, so retries cannot create duplicates.
  const offerId = randomId("ofr");
  try {
    await c.env.DB.prepare(
      `INSERT INTO offers (id, owner_id, client_ref, category, state, version, valid_from, valid_until, terms, updated_at)
       VALUES (?, ?, ?, ?, 'PENDING', 0, ?, ?, ?, ?)`,
    ).bind(offerId, me.id, clientRef ?? null, terms.category, terms.valid_from, terms.valid_until, JSON.stringify(terms), now).run();
  } catch (e) {
    if (clientRef && String(e).includes("UNIQUE")) {
      const ex = await c.env.DB.prepare("SELECT id FROM offers WHERE owner_id = ? AND client_ref = ?").bind(me.id, clientRef).first<{ id: string }>();
      if (ex) {
        try { return c.json({ ...(await stub(c.env, ex.id).getView()), idempotent: true }, 200); }
        catch { return c.json({ error: "in_progress" }, 409); }
      }
    }
    throw e;
  }
  try {
    return c.json(await stub(c.env, offerId).init(me.id, offerId, terms, proofOf(c, body)), 201);
  } catch (e) {
    await c.env.DB.prepare("DELETE FROM offers WHERE id = ? AND state = 'PENDING'").bind(offerId).run();
    throw e;
  }
});

offers.post("/:id/amend", requireActive(2), async (c) => {
  const me = c.get("agent");
  const id = c.req.param("id");
  const body = await c.req.text();
  const p = await parse(body, Amend);
  if ("error" in p) return c.json({ error: p.error, issues: p.issues }, p.status);
  if ((await accessFor(c.env, id, me.id)) !== "owner") return c.json({ error: "not_found" }, 404);
  const owner = await loadOwner(c.env, me.id);
  if (!owner) return c.json({ error: "forbidden" }, 403);
  try {
    const cur = await stub(c.env, id).getView();
    const problems = await offerProblems(p.data.terms, owner, c.env, Math.floor(Date.now() / 1000), cur.terms.valid_from);
    if (problems.length) return c.json({ error: "offer_rejected", problems }, 422);
    return c.json(await stub(c.env, id).amend(me.id, p.data.base_version, p.data.terms, proofOf(c, body)));
  } catch (e) {
    const m = doError(e);
    if (m) return c.json({ error: m[1] }, m[0] as 409 | 422);
    throw e;
  }
});

offers.post("/:id/revoke", requireActive(2), async (c) => {
  const me = c.get("agent");
  const id = c.req.param("id");
  if ((await accessFor(c.env, id, me.id)) !== "owner") return c.json({ error: "not_found" }, 404);
  try {
    return c.json(await stub(c.env, id).revoke(me.id));
  } catch (e) {
    const m = doError(e);
    if (m) return c.json({ error: m[1] }, m[0] as 409 | 422);
    throw e;
  }
});

offers.get("/:id/audit", requireActive(2), async (c) => {
  const id = c.req.param("id");
  if ((await accessFor(c.env, id, c.get("agent").id)) !== "owner") return c.json({ error: "not_found" }, 404);
  return c.json(await stub(c.env, id).audit());
});

// Who the offer went to, and who has acknowledged which version.
offers.get("/:id/routes", requireActive(2), async (c) => {
  const id = c.req.param("id");
  if ((await accessFor(c.env, id, c.get("agent").id)) !== "owner") return c.json({ error: "not_found" }, 404);
  const { results } = await c.env.DB.prepare(
    `SELECT r.recipient_id, a.company_name AS recipient, r.score, r.status, r.acked_version, r.counter
       FROM offer_routes r JOIN agents a ON a.id = r.recipient_id WHERE r.offer_id = ? ORDER BY r.score DESC`,
  ).bind(id).all<Record<string, unknown>>();
  return c.json({ routes: results.map((r) => ({ ...r, counter: r.counter ? JSON.parse(String(r.counter)) : null })) });
});

// ---------- owner or recipient ----------
offers.get("/:id", requireActive(1), async (c) => {
  const id = c.req.param("id");
  if (!(await accessFor(c.env, id, c.get("agent").id))) return c.json({ error: "not_found" }, 404);
  return c.json(await stub(c.env, id).getView());
});

// ---------- recipient: signed acknowledgements ----------
offers.post("/:id/acks", requireActive(1), async (c) => {
  const me = c.get("agent");
  const id = c.req.param("id");
  const p = await parse(await c.req.text(), Ack);
  if ("error" in p) return c.json({ error: p.error, issues: p.issues }, p.status);
  const a = p.data;

  const route = await c.env.DB.prepare("SELECT id, status FROM offer_routes WHERE offer_id = ? AND recipient_id = ?").bind(id, me.id).first<{ id: string; status: string }>();
  if (!route) return c.json({ error: "not_found" }, 404); // only the agents an offer was routed to may answer it

  const proposal = a.type === "ALIGN_ACK" || a.type === "COUNTER" || a.type === "DECLINE";
  const kinds = proposal ? ["PROPOSAL"] : ["CHANGE", "EXPIRY", "REVOKE"];
  const d = await c.env.DB.prepare(
    `SELECT id, kind, version FROM deliveries WHERE route_id = ? AND status IN ('SENT','PENDING') AND kind IN (${kinds.map(() => "?").join(",")}) ORDER BY created_at DESC LIMIT 1`,
  ).bind(route.id, ...kinds).first<{ id: string; kind: string; version: number }>();
  if (!d) return c.json({ error: "nothing_to_acknowledge" }, 409);
  if (a.version !== d.version) return c.json({ error: "stale_version", expected: d.version }, 409);

  const now = Math.floor(Date.now() / 1000);
  let status = route.status;
  if (a.type === "ALIGN_ACK") status = "ALIGNED";
  else if (a.type === "COUNTER") status = "COUNTERED";
  else if (a.type === "DECLINE") status = "DECLINED";
  else status = d.kind === "CHANGE" ? "ALIGNED" : "CLOSED"; // expiry / revoke acknowledged: the promo is fully wound down

  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE deliveries SET status = 'ACKED' WHERE id = ?").bind(d.id),
    c.env.DB.prepare("UPDATE offer_routes SET status = ?, acked_version = ?, counter = ?, updated_at = ? WHERE id = ?")
      .bind(status, a.version, a.counter ? JSON.stringify(a.counter) : null, now, route.id),
    // The request signature itself is the receipt.
    c.env.DB.prepare("INSERT INTO acks (delivery_id, route_id, agent_id, type, version, digest, signature, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(d.id, route.id, me.id, a.type, a.version, c.req.header(HEADER.digest)!, c.req.header(HEADER.signature)!, now),
  ]);
  emit(c.env, "ack.received", { offer_id: id, agent_id: me.id, type: a.type, version: a.version, route_status: status });
  return c.json({ route_status: status, delivery: d.kind });
});

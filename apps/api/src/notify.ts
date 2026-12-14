import type { Env } from "./types";
import { randomId } from "./lib";

export async function kick(env: Env): Promise<void> {
  try {
    await env.DISPATCH.get(env.DISPATCH.idFromName("main")).kick();
  } catch (e) {
    console.error("dispatcher kick failed", e);
  }
}

// Queue a change / expiry / revoke notice to every recipient, superseding anything still in flight for them.
export async function enqueueChange(env: Env, offerId: string, kind: "CHANGE" | "EXPIRY" | "REVOKE", version: number): Promise<number> {
  const now = Math.floor(Date.now() / 1000);
  const { results } = await env.DB.prepare(
    "SELECT id, recipient_id FROM offer_routes WHERE offer_id = ? AND status IN ('PROPOSED','ALIGNED','COUNTERED','SUSPENDED')",
  ).bind(offerId).all<{ id: string; recipient_id: string }>();
  if (results.length === 0) return 0;
  const stmts = [
    env.DB.prepare("UPDATE deliveries SET status = 'SUPERSEDED' WHERE offer_id = ? AND status IN ('PENDING','SENT')").bind(offerId),
    ...results.map((r) =>
      env.DB.prepare(
        "INSERT INTO deliveries (id, route_id, offer_id, recipient_id, kind, version, status, attempts, next_at, created_at) VALUES (?, ?, ?, ?, ?, ?, 'PENDING', 0, ?, ?)",
      ).bind(randomId("dlv"), r.id, offerId, r.recipient_id, kind, version, now, now),
    ),
  ];
  await env.DB.batch(stmts);
  await kick(env);
  return results.length;
}

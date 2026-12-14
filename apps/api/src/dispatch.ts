import { DurableObject } from "cloudflare:workers";
import { signRequest } from "@agentnet/core/client";
import type { Env } from "./types";
import { webhookProblem } from "./lib";
import { emit } from "./hub";
import { timed } from "./metrics";

const BACKOFF_SECONDS = [2, 5, 15];
const MAX_SEND_FAILURES = 4; // network or non-2xx failures
const MAX_UNACKED_SENDS = 3; // delivered but never acknowledged

interface Due {
  id: string;
  route_id: string;
  offer_id: string;
  recipient_id: string;
  kind: string;
  attempts: number;
  webhook_url: string;
  domain: string;
  company_name: string;
}

// A single dispatcher with an alarm: wakes only when a delivery is due or an ack deadline passes.
export class DispatchDO extends DurableObject<Env> {
  async kick(): Promise<void> {
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || cur > Date.now() + 20) await this.ctx.storage.setAlarm(Date.now() + 20);
  }

  async alarm(): Promise<void> {
    try {
      await runDue(this.env);
    } catch (e) {
      console.error("dispatch run failed", e);
    }
    const now = Math.floor(Date.now() / 1000);
    const a = await this.env.DB.prepare("SELECT MIN(next_at) AS t FROM deliveries WHERE status = 'PENDING'").first<{ t: number | null }>();
    const b = await this.env.DB.prepare("SELECT MIN(ack_deadline) AS t FROM deliveries WHERE status = 'SENT'").first<{ t: number | null }>();
    const times = [a?.t, b?.t].filter((x): x is number => typeof x === "number");
    if (times.length) await this.ctx.storage.setAlarm(Math.max(Math.min(...times), now) * 1000 + 50);
  }
}

async function runDue(env: Env): Promise<void> {
  const now = Math.floor(Date.now() / 1000);

  // Delivered but not acknowledged in time: resend a few times, then suspend that recipient's promo (fail-safe).
  const late = await env.DB.prepare("SELECT id, route_id, offer_id, recipient_id, attempts FROM deliveries WHERE status = 'SENT' AND ack_deadline <= ? LIMIT 25")
    .bind(now).all<{ id: string; route_id: string; offer_id: string; recipient_id: string; attempts: number }>();
  for (const d of late.results) {
    if (d.attempts >= MAX_UNACKED_SENDS) {
      await env.DB.batch([
        env.DB.prepare("UPDATE deliveries SET status = 'FAILED', last_error = 'no_ack' WHERE id = ?").bind(d.id),
        env.DB.prepare("UPDATE offer_routes SET status = 'SUSPENDED', updated_at = ? WHERE id = ? AND status NOT IN ('CLOSED','DECLINED')").bind(now, d.route_id),
      ]);
      emit(env, "route.suspended", { offer_id: d.offer_id, recipient_id: d.recipient_id, reason: "no_ack" });
    } else {
      await env.DB.prepare("UPDATE deliveries SET status = 'PENDING', next_at = ? WHERE id = ?").bind(now, d.id).run();
    }
  }

  const due = await env.DB.prepare(
    `SELECT d.id, d.route_id, d.offer_id, d.recipient_id, d.kind, d.attempts, a.webhook_url, a.domain, a.company_name
       FROM deliveries d JOIN agents a ON a.id = d.recipient_id
      WHERE d.status = 'PENDING' AND d.next_at <= ? ORDER BY d.next_at LIMIT 25`,
  ).bind(now).all<Due>();
  await Promise.allSettled(due.results.map((d) => timed("deliver", () => sendOne(env, d))));
}

async function sendOne(env: Env, d: Due): Promise<void> {
  const now = () => Math.floor(Date.now() / 1000);
  const fail = async (error: string) => {
    const attempts = d.attempts + 1;
    if (attempts >= MAX_SEND_FAILURES) {
      await env.DB.batch([
        env.DB.prepare("UPDATE deliveries SET status = 'FAILED', attempts = ?, last_error = ? WHERE id = ?").bind(attempts, error, d.id),
        env.DB.prepare("UPDATE offer_routes SET status = 'SUSPENDED', updated_at = ? WHERE id = ? AND status NOT IN ('CLOSED','DECLINED')").bind(now(), d.route_id),
      ]);
      emit(env, "route.suspended", { offer_id: d.offer_id, recipient: d.company_name, reason: error });
    } else {
      const wait = BACKOFF_SECONDS[Math.min(d.attempts, BACKOFF_SECONDS.length - 1)] ?? 15;
      await env.DB.prepare("UPDATE deliveries SET attempts = ?, next_at = ?, last_error = ? WHERE id = ?").bind(attempts, now() + wait, error, d.id).run();
      emit(env, "delivery.retry", { offer_id: d.offer_id, recipient: d.company_name, error, in_seconds: wait });
    }
  };

  const problem = webhookProblem(d.webhook_url, d.domain, "webhook", env.DEV_ALLOW_LOCAL_WEBHOOKS === "true");
  if (problem) return fail(problem);
  if (!env.PLATFORM_PRIVATE_KEY) return fail("platform_key_missing");

  try {
    const stub = env.OFFER.get(env.OFFER.idFromName(d.offer_id));
    const view = await stub.getView();
    const proof = await stub.getProof(view.version);
    const owner = await env.DB.prepare(
      `SELECT a.id AS agent_id, a.company_name, a.domain, k.key_id, k.public_key
         FROM agents a JOIN agent_keys k ON k.agent_id = a.id AND k.status = 'active' WHERE a.id = ? LIMIT 1`,
    ).bind(view.owner_id).first<Record<string, string>>();

    const body = JSON.stringify({
      type: d.kind,
      delivery_id: d.id,
      offer_id: d.offer_id,
      version: view.version,
      state: view.state,
      sent_at: now(),
      owner,
      terms: view.terms,
      origin_proof: proof,
      head_hash: view.head_hash,
    });
    const path = new URL(d.webhook_url).pathname + new URL(d.webhook_url).search;
    const headers = await signRequest({
      method: "POST", path, body, agentId: "platform", keyId: env.PLATFORM_KEY_ID ?? "plat_dev_1", privateKey: env.PLATFORM_PRIVATE_KEY,
    });
    const res = await fetch(d.webhook_url, { method: "POST", headers, body, redirect: "manual", signal: AbortSignal.timeout(5000) });
    if (res.status < 200 || res.status > 299) return fail(`http_${res.status}`);

    const sla = Number(env.ACK_SLA_SECONDS ?? "120");
    await env.DB.prepare("UPDATE deliveries SET status = 'SENT', attempts = attempts + 1, version = ?, ack_deadline = ?, last_error = NULL WHERE id = ?")
      .bind(view.version, now() + sla, d.id).run();
    emit(env, "delivery.sent", { offer_id: d.offer_id, recipient: d.company_name, kind: d.kind, version: view.version });
  } catch (e) {
    return fail(String((e as Error)?.message ?? e).slice(0, 80));
  }
}

import { Hono } from "hono";
import { z } from "zod";
import { fromB64url, toB64url } from "@agentnet/core";
import type { AppEnv } from "../types";
import { authenticate, forgetKey, requireActive } from "../auth";
import { DOMAIN_RE, randomId, webhookProblem } from "../lib";
import { setProfile } from "../profile";
import { emit } from "../hub";

export const agents = new Hono<AppEnv>();

const Register = z
  .object({
    company_name: z.string().trim().min(2).max(100),
    domain: z.string().trim().toLowerCase().regex(DOMAIN_RE),
    webhook_url: z.string().trim().max(300),
    public_key: z.string().regex(/^[A-Za-z0-9_-]{43}$/), // 32 raw bytes as unpadded base64url
    categories: z.array(z.string().trim().toLowerCase().min(1).max(40)).min(1).max(10),
    regions: z.array(z.string().trim().toUpperCase().min(1).max(10)).min(1).max(20),
    interest_manifesto: z.string().trim().min(10).max(500).optional(),
  })
  .strict();

const Profile = z.object({ manifesto: z.string().trim().min(10).max(500) }).strict();

// 1) Anyone can register, but starts at tier 0 / pending and can do nothing else yet.
agents.post("/register", async (c) => {
  const ip = c.req.header("cf-connecting-ip") ?? "unknown";
  const limiter = c.env.GUARD.get(c.env.GUARD.idFromName(`ip:${ip}`));
  if (!(await limiter.hit(Number(c.env.REGISTER_LIMIT_PER_MINUTE ?? "10")))) return c.json({ error: "rate_limited" }, 429);

  let raw: unknown;
  try {
    raw = JSON.parse(await c.req.text());
  } catch {
    return c.json({ error: "invalid_json" }, 400);
  }
  const parsed = Register.safeParse(raw);
  if (!parsed.success) return c.json({ error: "invalid_body", issues: parsed.error.flatten().fieldErrors }, 400);
  const b = parsed.data;

  const problem = webhookProblem(b.webhook_url, b.domain, "webhook_url", c.env.DEV_ALLOW_LOCAL_WEBHOOKS === "true");
  if (problem) return c.json({ error: "invalid_webhook_url", detail: problem }, 400);
  if (fromB64url(b.public_key).length !== 32) return c.json({ error: "invalid_public_key" }, 400);

  const now = Math.floor(Date.now() / 1000);
  const agentId = randomId("agt");
  const keyId = randomId("key");
  const challenge = toB64url(crypto.getRandomValues(new Uint8Array(24)));

  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO agents (id, company_name, domain, webhook_url, categories, regions, tier, status, challenge, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, 'pending', ?, ?)`,
    ).bind(agentId, b.company_name, b.domain, b.webhook_url, JSON.stringify(b.categories), JSON.stringify(b.regions), challenge, now),
    c.env.DB.prepare(`INSERT INTO agent_keys (key_id, agent_id, public_key, created_at) VALUES (?, ?, ?, ?)`).bind(
      keyId, agentId, b.public_key, now,
    ),
    c.env.DB.prepare(`INSERT INTO audit (ts, agent_id, event, detail) VALUES (?, ?, 'agent.registered', ?)`).bind(
      now, agentId, b.domain,
    ),
  ]);

  if (b.interest_manifesto) await setProfile(c.env, agentId, b.interest_manifesto);
  emit(c.env, "agent.registered", { agent_id: agentId, company: b.company_name, domain: b.domain, tier: 0 });

  return c.json(
    {
      agent_id: agentId,
      key_id: keyId,
      tier: 0,
      status: "pending",
      verification: {
        publish_at: `https://${b.domain}/.well-known/agentnet.json`,
        content: { agent_id: agentId, key_id: keyId, challenge, public_key: b.public_key },
        next: `POST /v1/agents/${agentId}/verify (signed)`,
      },
    },
    201,
  );
});

// 2) Prove control of the domain: the company publishes the challenge file, we fetch it.
agents.post("/:id/verify", authenticate, async (c) => {
  const me = c.get("agent");
  if (c.req.param("id") !== me.id) return c.json({ error: "forbidden" }, 403);

  const row = await c.env.DB.prepare(
    `SELECT a.domain, a.challenge, a.tier, a.status, k.public_key AS publicKey
       FROM agents a JOIN agent_keys k ON k.agent_id = a.id AND k.key_id = ?
      WHERE a.id = ?`,
  )
    .bind(me.keyId, me.id)
    .first<{ domain: string; challenge: string; tier: number; status: string; publicKey: string }>();
  if (!row) return c.json({ error: "not_found" }, 404);
  if (row.tier >= 1) return c.json({ tier: row.tier, status: row.status, already_verified: true });

  let ok = c.env.DEV_SKIP_DOMAIN_VERIFY === "true";
  if (!ok) ok = await checkWellKnown(row.domain, { agent_id: me.id, key_id: me.keyId, challenge: row.challenge, public_key: row.publicKey });

  const now = Math.floor(Date.now() / 1000);
  if (!ok) {
    await c.env.DB.prepare(`INSERT INTO audit (ts, agent_id, event, detail) VALUES (?, ?, 'agent.verify_failed', ?)`)
      .bind(now, me.id, row.domain).run();
    return c.json({ error: "verification_failed", detail: "well-known file missing or does not match" }, 422);
  }

  try {
    await c.env.DB.batch([
      c.env.DB.prepare(`UPDATE agents SET tier = 1, status = 'active' WHERE id = ?`).bind(me.id),
      c.env.DB.prepare(`INSERT INTO audit (ts, agent_id, event, detail) VALUES (?, ?, 'agent.verified_t1', ?)`).bind(now, me.id, row.domain),
    ]);
  } catch {
    // Unique index: another agent already owns this verified domain.
    return c.json({ error: "domain_already_verified" }, 409);
  }
  forgetKey(me.keyId); // so the new tier is seen immediately, not after the cache expires
  emit(c.env, "agent.verified", { agent_id: me.id, company: row.domain, tier: 1 });
  return c.json({ tier: 1, status: "active" });
});

// Interests: embedded once here (GPU when available, free local fallback otherwise).
agents.put("/me/profile", authenticate, async (c) => {
  const me = c.get("agent");
  let raw: unknown;
  try { raw = JSON.parse(await c.req.text()); } catch { return c.json({ error: "invalid_json" }, 400); }
  const p = Profile.safeParse(raw);
  if (!p.success) return c.json({ error: "invalid_body" }, 400);
  const r = await setProfile(c.env, me.id, p.data.manifesto);
  return c.json({ ok: true, gpu_embedding: r.gpu });
});

// 3) Who am I (always read fresh from the database).
agents.get("/me", authenticate, async (c) => {
  const me = c.get("agent");
  const row = await c.env.DB.prepare(
    `SELECT id, company_name, domain, webhook_url, categories, regions, tier, status FROM agents WHERE id = ?`,
  ).bind(me.id).first<Record<string, unknown>>();
  if (!row) return c.json({ error: "not_found" }, 404);
  return c.json({ ...row, categories: JSON.parse(String(row.categories)), regions: JSON.parse(String(row.regions)) });
});

// 4) Directory of active verified agents (the console will subscribe to changes in a later phase).
agents.get("/", authenticate, requireActive(1), async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT id, company_name, domain, categories, regions, tier FROM agents WHERE status = 'active' ORDER BY created_at DESC LIMIT 200`,
  ).all<Record<string, unknown>>();
  return c.json({
    agents: results.map((r) => ({ ...r, categories: JSON.parse(String(r.categories)), regions: JSON.parse(String(r.regions)) })),
  });
});

async function checkWellKnown(
  domain: string,
  expected: { agent_id: string; key_id: string; challenge: string; public_key: string },
): Promise<boolean> {
  try {
    const res = await fetch(`https://${domain}/.well-known/agentnet.json`, {
      redirect: "manual", // never follow redirects to somewhere else
      signal: AbortSignal.timeout(4000),
      headers: { accept: "application/json" },
    });
    if (res.status !== 200) return false;
    const len = Number(res.headers.get("content-length") ?? "0");
    if (len > 4096) return false;
    const text = await res.text();
    if (text.length > 4096) return false;
    const j = JSON.parse(text) as Record<string, unknown>;
    return (
      j.agent_id === expected.agent_id &&
      j.key_id === expected.key_id &&
      j.challenge === expected.challenge &&
      j.public_key === expected.public_key
    );
  } catch {
    return false;
  }
}

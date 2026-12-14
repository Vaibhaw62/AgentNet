import { Hono } from "hono";
import type { AppEnv } from "../types";
import { forgetKey } from "../auth";
import { adminOnly } from "../adminguard";
import { emit } from "../hub";

export const admin = new Hono<AppEnv>();
admin.use("*", adminOnly);

async function forgetAgentKeys(env: AppEnv["Bindings"], agentId: string) {
  const { results } = await env.DB.prepare("SELECT key_id FROM agent_keys WHERE agent_id = ?").bind(agentId).all<{ key_id: string }>();
  for (const r of results) forgetKey(r.key_id);
}

// Tier 1 -> tier 2 after you have checked the company's business records yourself.
admin.post("/agents/:id/approve", async (c) => {
  const id = c.req.param("id");
  const row = await c.env.DB.prepare("SELECT tier, company_name FROM agents WHERE id = ?").bind(id).first<{ tier: number; company_name: string }>();
  if (!row) return c.json({ error: "not_found" }, 404);
  if (row.tier < 1) return c.json({ error: "not_domain_verified" }, 409);
  const now = Math.floor(Date.now() / 1000);
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE agents SET tier = 2, status = 'active' WHERE id = ?").bind(id),
    c.env.DB.prepare("INSERT INTO audit (ts, agent_id, event, detail) VALUES (?, ?, 'agent.approved_t2', NULL)").bind(now, id),
  ]);
  await forgetAgentKeys(c.env, id);
  emit(c.env, "agent.approved", { agent_id: id, company: row.company_name, tier: 2 });
  return c.json({ tier: 2, status: "active" });
});

// Kill switch.
admin.post("/agents/:id/suspend", async (c) => {
  const id = c.req.param("id");
  const now = Math.floor(Date.now() / 1000);
  const res = await c.env.DB.prepare("UPDATE agents SET status = 'suspended' WHERE id = ?").bind(id).run();
  if (!res.meta.changes) return c.json({ error: "not_found" }, 404);
  await c.env.DB.prepare("INSERT INTO audit (ts, agent_id, event, detail) VALUES (?, ?, 'agent.suspended', NULL)").bind(now, id).run();
  await forgetAgentKeys(c.env, id);
  emit(c.env, "agent.suspended", { agent_id: id });
  return c.json({ status: "suspended" });
});

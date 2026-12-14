import { Hono } from "hono";
import { cors } from "hono/cors";
import type { AppEnv } from "../types";
import { adminOnly } from "../adminguard";
import { snapshot } from "../metrics";

// Read-only data for the test console. Protected by the admin token; removable without touching anything else.
export const consoleApi = new Hono<AppEnv>();
consoleApi.use("*", cors({ origin: "*", allowHeaders: ["authorization", "content-type"] }));
consoleApi.use("*", adminOnly);

consoleApi.get("/ws", (c) => {
  if (c.req.header("upgrade")?.toLowerCase() !== "websocket") return c.text("expected websocket", 426);
  return c.env.HUB.get(c.env.HUB.idFromName("main")).fetch(c.req.raw);
});

consoleApi.get("/state", async (c) => {
  const agents = await c.env.DB.prepare(
    "SELECT id, company_name, domain, tier, status, categories, regions, manifesto FROM agents ORDER BY created_at DESC LIMIT 200",
  ).all<Record<string, unknown>>();
  const offers = await c.env.DB.prepare(
    `SELECT o.id, o.owner_id, a.company_name AS owner, o.state, o.version, o.category, o.valid_until, o.terms
       FROM offers o JOIN agents a ON a.id = o.owner_id WHERE o.state != 'PENDING' ORDER BY o.updated_at DESC LIMIT 50`,
  ).all<Record<string, unknown>>();
  const routes = await c.env.DB.prepare(
    `SELECT r.offer_id, a.company_name AS recipient, r.score, r.status, r.acked_version
       FROM offer_routes r JOIN agents a ON a.id = r.recipient_id
      WHERE r.offer_id IN (SELECT id FROM offers ORDER BY updated_at DESC LIMIT 50)`,
  ).all<Record<string, unknown>>();
  return c.json({
    agents: agents.results.map((a) => ({ ...a, categories: JSON.parse(String(a.categories)), regions: JSON.parse(String(a.regions)) })),
    offers: offers.results.map((o) => ({ ...o, terms: JSON.parse(String(o.terms)) })),
    routes: routes.results,
  });
});

consoleApi.get("/metrics", (c) => c.json(snapshot()));

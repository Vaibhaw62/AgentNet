import type { MiddlewareHandler } from "hono";
import { constantTimeEqual } from "@agentnet/core";
import type { AppEnv } from "./types";

// Human-operated routes. Disabled entirely unless ADMIN_TOKEN is set. Token comes from the
// Authorization header, or ?token= (browsers cannot set headers on a WebSocket).
export const adminOnly: MiddlewareHandler<AppEnv> = async (c, next) => {
  const limiter = c.env.GUARD.get(c.env.GUARD.idFromName(`admin:${c.req.header("cf-connecting-ip") ?? "unknown"}`));
  if (!(await limiter.hit(120))) return c.json({ error: "rate_limited" }, 429);
  const token = c.env.ADMIN_TOKEN;
  if (!token) return c.json({ error: "not_found" }, 404);
  const given = (c.req.header("authorization") ?? "").replace(/^Bearer\s+/i, "") || (c.req.query("token") ?? "");
  if (!constantTimeEqual(given, token)) return c.json({ error: "unauthorized" }, 401);
  await next();
};

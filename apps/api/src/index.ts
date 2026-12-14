import { Hono } from "hono";
import type { AppEnv } from "./types";
import { agents } from "./routes/agents";
import { offers } from "./routes/offers";
import { admin } from "./routes/admin";
import { consoleApi } from "./routes/console";

// Durable Object classes must be exported from the entry file.
export { Guard } from "./guard";
export { OfferDO } from "./offer-do";
export { DispatchDO } from "./dispatch";
export { HubDO } from "./hub";

const app = new Hono<AppEnv>();

app.use("*", async (c, next) => {
  await next();
  if (c.req.path.endsWith("/ws")) return; // upgraded sockets have immutable headers
  c.header("cache-control", "no-store");
  c.header("x-content-type-options", "nosniff");
});

app.get("/health", (c) => c.json({ ok: true }));

// Agents use this to verify everything the platform sends them.
app.get("/v1/platform-key", (c) => {
  if (!c.env.PLATFORM_PUBLIC_KEY) return c.json({ error: "not_configured" }, 503);
  return c.json({ key_id: c.env.PLATFORM_KEY_ID ?? "plat_dev_1", public_key: c.env.PLATFORM_PUBLIC_KEY });
});

app.route("/v1/agents", agents);
app.route("/v1/offers", offers);
app.route("/v1/admin", admin);
app.route("/v1/console", consoleApi);

app.notFound((c) => c.json({ error: "not_found" }, 404));
app.onError((err, c) => {
  console.error("unhandled", err); // visible in logs, never returned to the caller
  // Free-tier D1 quota used up: fail closed, tell callers when to retry.
  if (/D1/i.test(String(err)) && /(exceed|quota|limit)/i.test(String(err))) {
    c.header("retry-after", "3600");
    return c.json({ error: "temporarily_unavailable" }, 503);
  }
  return c.json({ error: "internal_error" }, 500);
});

export default app;

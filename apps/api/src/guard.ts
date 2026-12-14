import { DurableObject } from "cloudflare:workers";
import type { Env } from "./types";

// One Guard per agent id (and per IP for unauthenticated routes).
// Gives replay protection (nonce store) and a per-minute rate limit in a single call,
// which keeps the hot path to one Durable Object round trip.
export class Guard extends DurableObject<Env> {
  private minute = 0;
  private count = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS nonces (nonce TEXT PRIMARY KEY, exp INTEGER NOT NULL)");
    ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS idx_nonces_exp ON nonces(exp)");
  }

  private bump(limitPerMinute: number): boolean {
    const m = Math.floor(Date.now() / 60000);
    if (m !== this.minute) {
      this.minute = m;
      this.count = 0;
    }
    this.count += 1;
    return this.count <= limitPerMinute;
  }

  // Rate limit only (no storage writes). Used for unauthenticated routes.
  async hit(limitPerMinute: number): Promise<boolean> {
    return this.bump(limitPerMinute);
  }

  // Rate limit + replay check. `exp` is when this nonce can be forgotten (unix seconds).
  async admit(nonce: string, exp: number, limitPerMinute: number): Promise<"ok" | "replay" | "rate_limited"> {
    if (!this.bump(limitPerMinute)) return "rate_limited";
    const now = Math.floor(Date.now() / 1000);
    this.ctx.storage.sql.exec("DELETE FROM nonces WHERE exp < ?", now);
    try {
      this.ctx.storage.sql.exec("INSERT INTO nonces (nonce, exp) VALUES (?, ?)", nonce, exp);
    } catch {
      return "replay"; // primary-key conflict means this nonce was already used
    }
    return "ok";
  }
}

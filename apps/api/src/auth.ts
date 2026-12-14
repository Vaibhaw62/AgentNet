import type { MiddlewareHandler } from "hono";
import {
  HEADER,
  MAX_SKEW_SECONDS,
  buildSigningString,
  constantTimeEqual,
  fromB64url,
  sha256B64url,
  verifySignature,
} from "@agentnet/core";
import type { AppEnv, Env } from "./types";
import { record } from "./metrics";

const RATE_LIMIT_PER_MINUTE = 120;
const KEY_CACHE_TTL_MS = 30_000;

interface KeyRecord {
  agentId: string;
  publicKey: string;
  keyStatus: string;
  agentStatus: string;
  tier: number;
}

// In-isolate cache: free, no KV writes. A revoked key stops working within KEY_CACHE_TTL_MS.
const keyCache = new Map<string, { rec: KeyRecord; until: number }>();

// Call after anything that changes a key or agent row (verify, revoke, suspend).
// Clears this isolate only; other isolates catch up within KEY_CACHE_TTL_MS.
export function forgetKey(keyId: string): void {
  keyCache.delete(keyId);
}

async function loadKey(env: Env, keyId: string): Promise<KeyRecord | null> {
  const hit = keyCache.get(keyId);
  if (hit && hit.until > Date.now()) return hit.rec;
  const rec = await env.DB.prepare(
    `SELECT k.agent_id AS agentId, k.public_key AS publicKey, k.status AS keyStatus,
            a.status AS agentStatus, a.tier AS tier
       FROM agent_keys k JOIN agents a ON a.id = k.agent_id
      WHERE k.key_id = ?`,
  )
    .bind(keyId)
    .first<KeyRecord>();
  if (!rec) return null;
  keyCache.set(keyId, { rec, until: Date.now() + KEY_CACHE_TTL_MS });
  return rec;
}

const fail = (c: Parameters<MiddlewareHandler>[0], status: 401 | 403 | 409 | 429, error: string) =>
  c.json({ error }, status);

// Identity ALWAYS comes from the verified key, never from the request body.
export const authenticate: MiddlewareHandler<AppEnv> = async (c, next) => {
  const t0 = performance.now();
  const get = (n: string) => c.req.header(n);
  const agentId = get(HEADER.agentId);
  const keyId = get(HEADER.keyId);
  const timestamp = get(HEADER.timestamp);
  const nonce = get(HEADER.nonce);
  const digest = get(HEADER.digest);
  const signature = get(HEADER.signature);

  if (!agentId || !keyId || !timestamp || !nonce || !digest || !signature) return fail(c, 401, "missing_auth_headers");

  const ts = Number(timestamp);
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isInteger(ts) || Math.abs(now - ts) > MAX_SKEW_SECONDS) return fail(c, 401, "stale_timestamp");
  if (nonce.length < 16 || nonce.length > 64) return fail(c, 401, "bad_nonce");

  // Recompute the body digest ourselves; never trust the header value.
  const body = await c.req.text();
  if (!constantTimeEqual(await sha256B64url(body), digest)) return fail(c, 401, "digest_mismatch");

  const rec = await loadKey(c.env, keyId);
  if (!rec || rec.agentId !== agentId || rec.keyStatus !== "active") return fail(c, 401, "unknown_key");
  if (rec.agentStatus === "suspended") return fail(c, 403, "agent_suspended");

  const url = new URL(c.req.url);
  const signingString = buildSigningString({
    method: c.req.method,
    pathWithQuery: url.pathname + url.search,
    timestamp,
    nonce,
    digest,
    agentId,
    keyId,
  });
  if (!(await verifySignature(fromB64url(rec.publicKey), signingString, signature))) {
    return fail(c, 401, "bad_signature");
  }

  // Only after a valid signature do we touch the Durable Object, so strangers cannot burn nonces or quotas.
  const guard = c.env.GUARD.get(c.env.GUARD.idFromName(agentId));
  const verdict = await guard.admit(nonce, ts + MAX_SKEW_SECONDS + 5, RATE_LIMIT_PER_MINUTE);
  if (verdict === "replay") return fail(c, 409, "replay_detected");
  if (verdict === "rate_limited") return fail(c, 429, "rate_limited");

  c.set("agent", { id: agentId, keyId, tier: rec.tier, status: rec.agentStatus });
  record("auth", performance.now() - t0);
  await next();
};

// Authorization gate: deny by default.
export const requireActive = (minTier = 1): MiddlewareHandler<AppEnv> => async (c, next) => {
  const a = c.get("agent");
  if (a.status !== "active" || a.tier < minTier) return c.json({ error: "insufficient_tier" }, 403);
  await next();
};

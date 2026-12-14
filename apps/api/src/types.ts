import type { Guard } from "./guard";
import type { OfferDO } from "./offer-do";
import type { DispatchDO } from "./dispatch";
import type { HubDO } from "./hub";

export interface Env {
  DB: D1Database;
  AI?: Ai; // Workers AI (GPU). Optional: everything has a local fallback
  GUARD: DurableObjectNamespace<Guard>;
  OFFER: DurableObjectNamespace<OfferDO>;
  DISPATCH: DurableObjectNamespace<DispatchDO>;
  HUB: DurableObjectNamespace<HubDO>;

  // Secrets (set with `wrangler secret put`, or .dev.vars locally)
  ADMIN_TOKEN?: string;
  PLATFORM_PRIVATE_KEY?: string; // base64url pkcs8 Ed25519, signs everything the platform sends
  PLATFORM_PUBLIC_KEY?: string;
  PLATFORM_KEY_ID?: string;

  // Tunables
  ROUTE_THRESHOLD?: string; // default 0.5
  ACK_SLA_SECONDS?: string; // default 120
  REGISTER_LIMIT_PER_MINUTE?: string; // per IP, default 10

  // Local-development switches. Never set these in production.
  DEV_SKIP_DOMAIN_VERIFY?: string;
  DEV_SKIP_TNC_CHECK?: string;
  DEV_SHORT_OFFERS?: string;
  DEV_ALLOW_LOCAL_WEBHOOKS?: string;
}

export interface AuthedAgent {
  id: string;
  keyId: string;
  tier: number;
  status: string;
}

export type AppEnv = {
  Bindings: Env;
  Variables: { agent: AuthedAgent };
};

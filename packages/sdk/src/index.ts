// What a company's agent uses to talk to AgentNet: sign requests, and verify everything it receives.
import {
  HEADER, MAX_SKEW_SECONDS, OfferTerms, buildSigningString, canonicalJson, fromB64url, sha256B64url, verifySignature,
  type OriginProof,
} from "@agentnet/core";
import { signRequest } from "@agentnet/core/client";

export { generateAgentKeys } from "@agentnet/core/client";
export type { OriginProof } from "@agentnet/core";

export interface ClientConfig {
  baseUrl: string;
  agentId: string;
  keyId: string;
  privateKey: string;
}
export interface HttpResult<T = any> { status: number; json: T }

export class AgentClient {
  constructor(private cfg: ClientConfig) {}

  static async register(baseUrl: string, body: Record<string, unknown>): Promise<HttpResult> {
    const res = await fetch(baseUrl + "/v1/agents/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  }

  async request(method: string, path: string, bodyObj?: unknown): Promise<HttpResult> {
    const body = bodyObj === undefined ? "" : JSON.stringify(bodyObj);
    const headers = await signRequest({ method, path, body, agentId: this.cfg.agentId, keyId: this.cfg.keyId, privateKey: this.cfg.privateKey });
    const res = await fetch(this.cfg.baseUrl + path, { method, headers, body: method === "GET" ? undefined : body });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  }

  verifyDomain() { return this.request("POST", `/v1/agents/${this.cfg.agentId}/verify`); }
  me() { return this.request("GET", "/v1/agents/me"); }
  directory() { return this.request("GET", "/v1/agents"); }
  setProfile(manifesto: string) { return this.request("PUT", "/v1/agents/me/profile", { manifesto }); }
  publish(terms: unknown, clientRef?: string) { return this.request("POST", "/v1/offers", { client_ref: clientRef, terms }); }
  amend(offerId: string, baseVersion: number, terms: unknown) { return this.request("POST", `/v1/offers/${offerId}/amend`, { base_version: baseVersion, terms }); }
  revoke(offerId: string) { return this.request("POST", `/v1/offers/${offerId}/revoke`); }
  getOffer(offerId: string) { return this.request("GET", `/v1/offers/${offerId}`); }
  routes(offerId: string) { return this.request("GET", `/v1/offers/${offerId}/routes`); }
  audit(offerId: string) { return this.request("GET", `/v1/offers/${offerId}/audit`); }
  ack(offerId: string, payload: { type: "ALIGN_ACK" | "COUNTER" | "DECLINE" | "CHANGE_ACK"; version: number; delivery_id?: string; counter?: { summary: string; value?: number }; reason?: string }) {
    return this.request("POST", `/v1/offers/${offerId}/acks`, payload);
  }
}

export async function fetchPlatformKey(baseUrl: string): Promise<{ key_id: string; public_key: string }> {
  const res = await fetch(baseUrl + "/v1/platform-key");
  if (!res.ok) throw new Error("platform key unavailable");
  return (await res.json()) as { key_id: string; public_key: string };
}

// Verify a webhook the platform sent. Checks freshness, body integrity, signature and replay.
export async function verifyPlatformRequest(opts: {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  platformPublicKey: string;
  seenNonces: Set<string>;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const h = (n: string) => {
    const v = opts.headers[n];
    return Array.isArray(v) ? v[0] : v;
  };
  const agentId = h(HEADER.agentId), keyId = h(HEADER.keyId), timestamp = h(HEADER.timestamp), nonce = h(HEADER.nonce), digest = h(HEADER.digest), signature = h(HEADER.signature);
  if (!agentId || !keyId || !timestamp || !nonce || !digest || !signature) return { ok: false, error: "missing_headers" };
  if (agentId !== "platform") return { ok: false, error: "not_from_platform" };
  const ts = Number(timestamp);
  if (!Number.isInteger(ts) || Math.abs(Math.floor(Date.now() / 1000) - ts) > MAX_SKEW_SECONDS) return { ok: false, error: "stale" };
  if ((await sha256B64url(opts.body)) !== digest) return { ok: false, error: "digest_mismatch" };
  const s = buildSigningString({ method: opts.method, pathWithQuery: opts.path, timestamp, nonce, digest, agentId, keyId });
  if (!(await verifySignature(fromB64url(opts.platformPublicKey), s, signature))) return { ok: false, error: "bad_signature" };
  if (opts.seenNonces.has(nonce)) return { ok: false, error: "replay" };
  opts.seenNonces.add(nonce);
  return { ok: true };
}

// Verify that an offer really came from its owner (the platform cannot forge this) and that the
// terms shown to you are exactly the terms the owner signed.
export async function verifyOriginProof(proof: OriginProof | null, ownerPublicKey: string, ownerAgentId: string, shownTerms: unknown): Promise<boolean> {
  if (!proof || proof.agent_id !== ownerAgentId) return false;
  if ((await sha256B64url(proof.body)) !== proof.digest) return false;
  const s = buildSigningString({ method: proof.method, pathWithQuery: proof.path, timestamp: proof.timestamp, nonce: proof.nonce, digest: proof.digest, agentId: proof.agent_id, keyId: proof.key_id });
  if (!(await verifySignature(fromB64url(ownerPublicKey), s, proof.signature))) return false;
  try {
    const signedTerms = OfferTerms.parse((JSON.parse(proof.body) as { terms: unknown }).terms);
    return canonicalJson(signedTerms) === canonicalJson(shownTerms);
  } catch {
    return false;
  }
}

// Phase 2 end-to-end test. Needs `pnpm dev` running with apps/api/.dev.vars (see .dev.vars.example).
import { generateAgentKeys, signRequest } from "@agentnet/core/client";

const BASE = process.env.BASE ?? "http://localhost:8787";
const ADMIN = process.env.ADMIN_TOKEN ?? "dev-admin-token";
const rows: Array<{ test: string; result: string; detail: string }> = [];
const check = (test: string, ok: boolean, detail = "") => rows.push({ test, result: ok ? "PASS" : "FAIL", detail: detail.slice(0, 90) });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => Math.floor(Date.now() / 1000);

async function raw(method: string, path: string, body: string, headers: Record<string, string>) {
  const res = await fetch(BASE + path, { method, headers, body: method === "GET" ? undefined : body });
  const text = await res.text();
  let json: any = {};
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json };
}

interface Agent { id: string; keyId: string; privateKey: string; domain: string }
async function newAgent(name: string, categories: string[], regions: string[], approve: boolean): Promise<Agent> {
  const keys = await generateAgentKeys();
  const domain = `${name}-${Math.random().toString(36).slice(2, 7)}.example.com`;
  const reg = await raw("POST", "/v1/agents/register", JSON.stringify({
    company_name: name, domain, webhook_url: `https://agent.${domain}/events`,
    public_key: keys.publicKey, categories, regions,
  }), { "content-type": "application/json" });
  const a: Agent = { id: reg.json.agent_id, keyId: reg.json.key_id, privateKey: keys.privateKey, domain };
  await call(a, "POST", `/v1/agents/${a.id}/verify`);
  if (approve) await raw("POST", `/v1/admin/agents/${a.id}/approve`, "", { authorization: `Bearer ${ADMIN}` });
  return a;
}
async function call(a: Agent, method: string, path: string, bodyObj?: unknown) {
  const body = bodyObj === undefined ? "" : JSON.stringify(bodyObj);
  const headers = await signRequest({ method, path, body, agentId: a.id, keyId: a.keyId, privateKey: a.privateKey });
  return raw(method, path, body, headers);
}
const terms = (a: Agent, over: Record<string, unknown> = {}) => ({
  category: "food-delivery", title: "Diwali week 5% off", summary: "Flat 5% off above 300",
  kind: "discount_percent", applies_to: "orders", value: 5, min_order: 300, max_benefit: 100,
  valid_from: now(), valid_until: now() + 3600, regions: ["IN"], stackable: false,
  tnc_url: `https://${a.domain}/offers/diwali-terms.html`, tnc_sha256: "A".repeat(43), ...over,
});

const swiggy = await newAgent("swiggy", ["food-delivery"], ["IN"], true);
const rival = await newAgent("rival", ["food-delivery"], ["IN"], true);
const tier1 = await newAgent("small", ["food-delivery"], ["IN"], false);

// --- authorization and gates
const t1 = await call(tier1, "POST", "/v1/offers", { terms: terms(tier1) });
check("tier-1 agent cannot publish -> 403", t1.status === 403, `status ${t1.status} ${JSON.stringify(t1.json)}`);

const pub = await call(swiggy, "POST", "/v1/offers", { client_ref: "diwali-1", terms: terms(swiggy) });
check("valid offer -> 201 ACTIVE v1", pub.status === 201 && pub.json.state === "ACTIVE" && pub.json.version === 1, JSON.stringify(pub.json).slice(0, 80));
const offerId: string = pub.json.id;

const bad = await call(swiggy, "POST", "/v1/offers", { terms: terms(swiggy, {
  value: 95, max_benefit: undefined, category: "banking", regions: ["US"], valid_from: now() - 86400,
  tnc_url: "https://evil.example.net/t.html",
}) });
check("bad offer -> 422 with all problems listed", bad.status === 422 && bad.json.problems?.length >= 5, `${bad.json.problems?.length} problems`);

const dup = await call(swiggy, "POST", "/v1/offers", { client_ref: "diwali-1", terms: terms(swiggy) });
check("same client_ref -> same offer, no duplicate", dup.status === 200 && dup.json.id === offerId && dup.json.idempotent === true);

check("other agent cannot read offer -> 404", (await call(rival, "GET", `/v1/offers/${offerId}`)).status === 404);
check("other agent cannot amend -> 404", (await call(rival, "POST", `/v1/offers/${offerId}/amend`, { base_version: 1, terms: terms(swiggy) })).status === 404);
check("other agent cannot revoke -> 404", (await call(rival, "POST", `/v1/offers/${offerId}/revoke`)).status === 404);

// --- amend and concurrency
const am = await call(swiggy, "POST", `/v1/offers/${offerId}/amend`, { base_version: 1, terms: terms(swiggy, { value: 8, valid_from: pub.json.terms.valid_from }) });
check("amend with base_version 1 -> v2", am.status === 200 && am.json.version === 2, JSON.stringify(am.json).slice(0, 80));
const stale = await call(swiggy, "POST", `/v1/offers/${offerId}/amend`, { base_version: 1, terms: terms(swiggy, { valid_from: pub.json.terms.valid_from }) });
check("stale base_version -> 409", stale.status === 409 && stale.json.error === "version_conflict");
const move = await call(swiggy, "POST", `/v1/offers/${offerId}/amend`, { base_version: 2, terms: terms(swiggy, { valid_from: now() + 500 }) });
check("changing start of an active offer -> 422", move.status === 422, JSON.stringify(move.json));

// --- tamper-evident log
const au = await call(swiggy, "GET", `/v1/offers/${offerId}/audit`);
check("audit chain valid, 2 events", au.status === 200 && au.json.chain.ok === true && au.json.chain.length === 2, JSON.stringify(au.json.chain));

// --- revoke
const rev = await call(swiggy, "POST", `/v1/offers/${offerId}/revoke`);
check("revoke -> REVOKED", rev.status === 200 && rev.json.state === "REVOKED");
check("amend after revoke -> 409", (await call(swiggy, "POST", `/v1/offers/${offerId}/amend`, { base_version: 2, terms: terms(swiggy, { valid_from: pub.json.terms.valid_from }) })).status === 409);

// --- timers: SCHEDULED -> ACTIVE -> EXPIRED, driven by the Durable Object alarm
const t0 = now();
const timed = await call(swiggy, "POST", "/v1/offers", { terms: terms(swiggy, { valid_from: t0 + 3, valid_until: t0 + 9 }) });
check("future start -> SCHEDULED", timed.status === 201 && timed.json.state === "SCHEDULED", JSON.stringify(timed.json).slice(0, 80));
await sleep(5000);
check("after start time -> ACTIVE (alarm)", (await call(swiggy, "GET", `/v1/offers/${timed.json.id}`)).json.state === "ACTIVE");
await sleep(6000);
const ended = await call(swiggy, "GET", `/v1/offers/${timed.json.id}`);
check("after end time -> EXPIRED (alarm)", ended.json.state === "EXPIRED", ended.json.state);
const au2 = await call(swiggy, "GET", `/v1/offers/${timed.json.id}/audit`);
check("timer events chained: PUBLISHED, ACTIVATED, EXPIRED", au2.json.chain?.ok === true && au2.json.events?.map((e: any) => e.type).join(",") === "PUBLISHED,ACTIVATED,EXPIRED", au2.json.events?.map((e: any) => e.type).join(","));

console.table(rows);
process.exit(rows.every((r) => r.result === "PASS") ? 0 : 1);

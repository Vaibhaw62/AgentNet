import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { AgentClient, fetchPlatformKey, generateAgentKeys, verifyOriginProof, verifyPlatformRequest } from "@agentnet/sdk";
import { signRequest } from "@agentnet/core/client";
import { AGENTS, type AgentDef, type Policy } from "./agents";

const PLATFORM = process.env.PLATFORM ?? "http://localhost:8787";
const ADMIN = process.env.ADMIN_TOKEN ?? "dev-admin-token";
const CONTROL_PORT = Number(process.env.SIM_PORT ?? 9000);
const KEYFILE = path.resolve(process.cwd(), ".sim-keys.json");

type Mode = "normal" | "silent" | "down";
interface Promo { company: string; version: number; title: string; value: number; kind: string; status: "applied" | "countered" | "declined" | "ended" }
interface Runtime {
  def: AgentDef; id: string; keyId: string; privateKey: string; publicKey: string; domain: string;
  client: AgentClient; mode: Mode; promos: Map<string, Promo>; log: string[]; seen: Set<string>;
}

const runtimes = new Map<string, Runtime>();
let platformKey = { key_id: "", public_key: "" };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => Math.floor(Date.now() / 1000);

function log(rt: Runtime, line: string) {
  rt.log.push(`${new Date().toISOString().slice(11, 19)} ${line}`);
  if (rt.log.length > 60) rt.log.shift();
  console.log(`[${rt.def.name}] ${line}`);
}

async function admin(method: string, p: string) {
  const res = await fetch(PLATFORM + p, { method, headers: { authorization: `Bearer ${ADMIN}` } });
  return { status: res.status, json: (await res.json().catch(() => ({}))) as any };
}

// ---------- boot: register, verify domain, get approved ----------
async function boot(def: AgentDef): Promise<Runtime> {
  const saved: Record<string, any> = fs.existsSync(KEYFILE) ? JSON.parse(fs.readFileSync(KEYFILE, "utf8")) : {};
  let rec = saved[def.name];
  let client: AgentClient | null = null;
  if (rec) {
    client = new AgentClient({ baseUrl: PLATFORM, agentId: rec.id, keyId: rec.keyId, privateKey: rec.privateKey });
    if ((await client.me()).status !== 200) { rec = null; client = null; } // database was reset, start over
  }
  if (!rec) {
    const keys = await generateAgentKeys();
    const domain = `${def.name}-${Math.random().toString(36).slice(2, 7)}.example.com`;
    const reg = await AgentClient.register(PLATFORM, {
      company_name: def.company, domain, webhook_url: `http://localhost:${def.port}/events`,
      public_key: keys.publicKey, categories: def.categories, regions: def.regions, interest_manifesto: def.manifesto,
    });
    if (reg.status !== 201) throw new Error(`register ${def.name}: ${reg.status} ${JSON.stringify(reg.json)}`);
    rec = { id: reg.json.agent_id, keyId: reg.json.key_id, privateKey: keys.privateKey, publicKey: keys.publicKey, domain };
    saved[def.name] = rec;
    fs.writeFileSync(KEYFILE, JSON.stringify(saved, null, 2));
    client = new AgentClient({ baseUrl: PLATFORM, agentId: rec.id, keyId: rec.keyId, privateKey: rec.privateKey });
  }
  const me = (await client!.me()).json;
  if (me.tier < 1) await client!.verifyDomain();
  if (me.tier < 2) await admin("POST", `/v1/admin/agents/${rec.id}/approve`);
  const rt: Runtime = { def, id: rec.id, keyId: rec.keyId, privateKey: rec.privateKey, publicKey: rec.publicKey, domain: rec.domain, client: client!, mode: "normal", promos: new Map(), log: [], seen: new Set() };
  runtimes.set(def.name, rt);
  return rt;
}

// ---------- decision policy ----------
function decide(policy: Policy, terms: any): { type: "ALIGN_ACK" | "COUNTER" | "DECLINE"; reason?: string; counter?: { summary: string; value?: number } } {
  if (policy.accepts !== "*" && !policy.accepts.includes(terms.category)) return { type: "DECLINE", reason: "category_not_in_policy" };
  if (policy.maxPercent !== undefined && String(terms.kind).endsWith("_percent") && terms.value > policy.maxPercent) return { type: "DECLINE", reason: "value_above_policy" };
  if (policy.counter) return { type: "COUNTER", counter: policy.counter };
  return { type: "ALIGN_ACK" };
}

// ---------- webhook handling ----------
async function handleEnvelope(rt: Runtime, env: any) {
  const proofOk = await verifyOriginProof(env.origin_proof, env.owner.public_key, env.owner.agent_id, env.terms);
  if (!proofOk) {
    log(rt, `REJECTED ${env.type} ${env.offer_id}: origin proof invalid`);
    if (env.type === "PROPOSAL") await rt.client.ack(env.offer_id, { type: "DECLINE", version: env.version, delivery_id: env.delivery_id, reason: "origin_proof_invalid" });
    return;
  }
  const t = env.terms;
  if (env.type === "PROPOSAL") {
    const d = decide(rt.def.policy, t);
    const status = d.type === "ALIGN_ACK" ? "applied" : d.type === "COUNTER" ? "countered" : "declined";
    rt.promos.set(env.offer_id, { company: env.owner.company_name, version: env.version, title: t.title, value: t.value, kind: t.kind, status });
    log(rt, `${env.type} v${env.version} from ${env.owner.company_name} -> ${d.type}${d.reason ? ` (${d.reason})` : ""}`);
    await rt.client.ack(env.offer_id, { type: d.type, version: env.version, delivery_id: env.delivery_id, counter: d.counter, reason: d.reason });
  } else if (env.type === "CHANGE") {
    const p = rt.promos.get(env.offer_id);
    if (p) { p.version = env.version; p.title = t.title; p.value = t.value; p.kind = t.kind; }
    log(rt, `CHANGE -> v${env.version} (${t.value})`);
    await rt.client.ack(env.offer_id, { type: "CHANGE_ACK", version: env.version, delivery_id: env.delivery_id });
  } else {
    const p = rt.promos.get(env.offer_id);
    if (p) p.status = "ended";
    log(rt, `${env.type} -> promo removed`);
    await rt.client.ack(env.offer_id, { type: "CHANGE_ACK", version: env.version, delivery_id: env.delivery_id });
  }
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => resolve(b)); });
}
const send = (res: http.ServerResponse, status: number, body: unknown, cors = false) => {
  res.writeHead(status, { "content-type": "application/json", ...(cors ? { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type", "access-control-allow-methods": "GET,POST,OPTIONS" } : {}) });
  res.end(JSON.stringify(body));
};

function startWebhook(rt: Runtime) {
  http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/state") return send(res, 200, stateOf(rt));
    if (req.method !== "POST" || req.url !== "/events") return send(res, 404, { error: "not_found" });
    const body = await readBody(req);
    if (rt.mode === "down") return send(res, 503, { error: "down" });
    const v = await verifyPlatformRequest({ method: "POST", path: "/events", headers: req.headers, body, platformPublicKey: platformKey.public_key, seenNonces: rt.seen });
    if (!v.ok) { log(rt, `rejected webhook: ${v.error}`); return send(res, 401, { error: v.error }); }
    send(res, 202, { accepted: true });
    if (rt.mode === "silent") return log(rt, "silent mode: not acknowledging");
    handleEnvelope(rt, JSON.parse(body)).catch((e) => log(rt, `handler error: ${e}`));
  }).listen(rt.def.port);
}

const stateOf = (rt: Runtime) => ({ name: rt.def.name, company: rt.def.company, id: rt.id, mode: rt.mode, promos: Object.fromEntries(rt.promos), log: rt.log.slice(-15) });

// ---------- control API (used by the console and the e2e test) ----------
function defaultTerms(rt: Runtime, over: Record<string, unknown> = {}, durationSeconds = 3600) {
  const o = rt.def.offer;
  return {
    category: o.category, title: o.title, summary: o.summary, kind: o.kind, applies_to: o.applies_to, value: o.value,
    min_order: 300, max_benefit: 100, valid_from: now(), valid_until: now() + durationSeconds, regions: rt.def.regions,
    tnc_url: `https://${rt.domain}/offers/terms.html`, tnc_sha256: "A".repeat(43), ...over,
  };
}

async function attack(type: string) {
  const sw = runtimes.get("swiggy")!;
  const sign = (o: Record<string, unknown>) => signRequest({ method: "GET", path: "/v1/agents/me", body: "", agentId: sw.id, keyId: sw.keyId, privateKey: sw.privateKey, ...o } as any);
  const get = async (h: Record<string, string>, p = "/v1/agents/me") => (await fetch(PLATFORM + p, { headers: h })).status;
  if (type === "replay") {
    const h = await sign({});
    const first = await get(h), second = await get(h);
    return { attack: "replayed request", expected: "200 then 409", got: `${first} then ${second}`, blocked: first === 200 && second === 409 };
  }
  if (type === "tamper") {
    const body = JSON.stringify({ terms: defaultTerms(sw) });
    const h = await signRequest({ method: "POST", path: "/v1/offers", body, agentId: sw.id, keyId: sw.keyId, privateKey: sw.privateKey });
    const got = (await fetch(PLATFORM + "/v1/offers", { method: "POST", headers: h, body: body.replace('"value":5', '"value":65') })).status;
    return { attack: "body changed after signing", expected: "401", got: String(got), blocked: got === 401 };
  }
  if (type === "forged") {
    const other = await generateAgentKeys();
    const h = await sign({ privateKey: other.privateKey });
    const got = await get(h);
    return { attack: "signed with someone else's key", expected: "401", got: String(got), blocked: got === 401 };
  }
  if (type === "stale") {
    const h = await sign({ timestamp: String(now() - 3600) });
    const got = await get(h);
    return { attack: "old captured request (1h old)", expected: "401", got: String(got), blocked: got === 401 };
  }
  if (type === "impersonate") {
    const k = await generateAgentKeys();
    const h = await signRequest({ method: "GET", path: "/v1/agents/me", body: "", agentId: "agt_doesnotexist", keyId: "key_doesnotexist", privateKey: k.privateKey });
    const got = await get(h);
    return { attack: "unregistered fake agent", expected: "401", got: String(got), blocked: got === 401 };
  }
  if (type === "foreign_webhook") {
    const k = await generateAgentKeys();
    const r = await AgentClient.register(PLATFORM, { company_name: "Evil Swiggy", domain: "swiggy.in", webhook_url: "https://evil.example.net/hook", public_key: k.publicKey, categories: ["food-delivery"], regions: ["IN"] });
    return { attack: "register real domain, callbacks to attacker", expected: "400", got: String(r.status), blocked: r.status === 400 };
  }
  if (type === "unverified_publish") {
    const k = await generateAgentKeys();
    const dom = `rogue-${Math.random().toString(36).slice(2, 7)}.example.com`;
    const r = await AgentClient.register(PLATFORM, { company_name: "Rogue", domain: dom, webhook_url: `https://agent.${dom}/e`, public_key: k.publicKey, categories: ["food-delivery"], regions: ["IN"] });
    const c = new AgentClient({ baseUrl: PLATFORM, agentId: r.json.agent_id, keyId: r.json.key_id, privateKey: k.privateKey });
    await c.verifyDomain(); // tier 1 only, never approved
    const got = (await c.publish(defaultTerms(sw, { tnc_url: `https://${dom}/t.html` }))).status;
    return { attack: "domain-verified but unapproved agent publishes", expected: "403", got: String(got), blocked: got === 403 };
  }
  if (type === "bad_offer") {
    const r = await sw.client.publish(defaultTerms(sw, { value: 95, max_benefit: undefined, valid_from: now() - 86400 }));
    return { attack: "95% offer, no cap, backdated", expected: "422", got: String(r.status), blocked: r.status === 422 };
  }
  return { attack: type, expected: "?", got: "unknown attack", blocked: false };
}

function startControl() {
  http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method === "OPTIONS") return send(res, 204, {}, true);
    const parts = url.pathname.split("/").filter(Boolean); // sim, :name, action...
    try {
      if (parts[0] !== "sim") return send(res, 404, { error: "not_found" }, true);
      if (req.method === "GET" && parts[1] === "agents") {
        return send(res, 200, [...runtimes.values()].map((r) => ({ name: r.def.name, company: r.def.company, id: r.id, mode: r.mode, categories: r.def.categories })), true);
      }
      if (req.method === "POST" && parts[1] === "attack") return send(res, 200, await attack(parts[2] ?? ""), true);
      const rt = runtimes.get(parts[1] ?? "");
      if (!rt) return send(res, 404, { error: "unknown_agent" }, true);
      const body = req.method === "POST" ? (JSON.parse((await readBody(req)) || "{}") as any) : {};
      const action = parts[2];
      if (req.method === "GET" && action === "state") return send(res, 200, stateOf(rt), true);
      if (req.method === "GET" && action === "offer") {
        const id = parts[3]!;
        return send(res, 200, { offer: (await rt.client.getOffer(id)).json, routes: (await rt.client.routes(id)).json.routes }, true);
      }
      if (action === "mode") { rt.mode = body.mode; return send(res, 200, { mode: rt.mode }, true); }
      if (action === "publish") {
        const r = await rt.client.publish(defaultTerms(rt, body.terms, body.durationSeconds), body.clientRef);
        return send(res, 200, r, true);
      }
      if (action === "amend") {
        const cur = (await rt.client.getOffer(body.offerId)).json.terms;
        const r = await rt.client.amend(body.offerId, body.baseVersion, { ...cur, ...body.terms });
        return send(res, 200, r, true);
      }
      if (action === "revoke") return send(res, 200, await rt.client.revoke(body.offerId), true);
      return send(res, 404, { error: "unknown_action" }, true);
    } catch (e) {
      return send(res, 500, { error: String(e) }, true);
    }
  }).listen(CONTROL_PORT);
}

// ---------- main ----------
for (let i = 0; i < 60; i++) {
  try { if ((await fetch(PLATFORM + "/health")).ok) break; } catch { /* not up yet */ }
  await sleep(1000);
}
platformKey = await fetchPlatformKey(PLATFORM);
for (const def of AGENTS) {
  const rt = await boot(def);
  startWebhook(rt);
  console.log(`booted ${def.name} (${rt.id}) on :${def.port}`);
}
startControl();
console.log(`SIM READY control=http://localhost:${CONTROL_PORT}`);

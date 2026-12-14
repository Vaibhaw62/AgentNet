// End-to-end security smoke test against a running `pnpm dev` (http://localhost:8787).
import { generateAgentKeys, signRequest } from "@agentnet/core/client";

const BASE = process.env.BASE ?? "http://localhost:8787";
const results: Array<[string, boolean, string]> = [];
const check = (name: string, ok: boolean, detail = "") => results.push([name, ok, detail]);

async function call(method: string, path: string, body: string, headers: Record<string, string>) {
  const res = await fetch(BASE + path, { method, headers, body: method === "GET" ? undefined : body });
  const text = await res.text();
  let json: any = {};
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json };
}

const keys = await generateAgentKeys();
const suffix = Math.random().toString(36).slice(2, 8);
const reg = await call("POST", "/v1/agents/register", JSON.stringify({
  company_name: "Swiggy Test",
  domain: `swiggy-${suffix}.example.com`,
  webhook_url: `https://agent.swiggy-${suffix}.example.com/events`,
  public_key: keys.publicKey,
  categories: ["food-delivery"],
  regions: ["IN"],
}), { "content-type": "application/json" });
check("register -> 201", reg.status === 201, JSON.stringify(reg.json).slice(0, 120));
const agentId: string = reg.json.agent_id;
const keyId: string = reg.json.key_id;
const sign = (method: string, path: string, body = "") =>
  signRequest({ method, path, body, agentId, keyId, privateKey: keys.privateKey });

const ssrf = await call("POST", "/v1/agents/register", JSON.stringify({
  company_name: "Evil", domain: "victim.example.com", webhook_url: "https://evil.example.net/hook",
  public_key: keys.publicKey, categories: ["x"], regions: ["IN"],
}), { "content-type": "application/json" });
check("webhook on foreign domain rejected -> 400", ssrf.status === 400);

check("unsigned /me rejected -> 401", (await call("GET", "/v1/agents/me", "", {})).status === 401);

const verifyPath = `/v1/agents/${agentId}/verify`;
const ver = await call("POST", verifyPath, "", await sign("POST", verifyPath));
check("verify (dev skip) -> 200 tier 1", ver.status === 200 && ver.json.tier === 1, JSON.stringify(ver.json));

const meHeaders = await sign("GET", "/v1/agents/me");
const me1 = await call("GET", "/v1/agents/me", "", meHeaders);
check("signed /me -> 200", me1.status === 200 && me1.json.id === agentId);

const replay = await call("GET", "/v1/agents/me", "", meHeaders);
check("replayed request -> 409", replay.status === 409, JSON.stringify(replay.json));

const tampered = await sign("POST", verifyPath, '{"a":1}');
const tam = await call("POST", verifyPath, '{"a":2}', tampered);
check("tampered body -> 401", tam.status === 401, JSON.stringify(tam.json));

const other = await generateAgentKeys();
const forged = await signRequest({ method: "GET", path: "/v1/agents/me", body: "", agentId, keyId, privateKey: other.privateKey });
check("forged signature -> 401", (await call("GET", "/v1/agents/me", "", forged)).status === 401);

const dir = await call("GET", "/v1/agents", "", await sign("GET", "/v1/agents"));
check("directory lists verified agent -> 200", dir.status === 200 && dir.json.agents?.some((a: any) => a.id === agentId));

console.table(results.map(([name, ok, detail]) => ({ test: name, result: ok ? "PASS" : "FAIL", detail })));
process.exit(results.every((r) => r[1]) ? 0 : 1);

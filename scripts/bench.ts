// Measures real request latency (signature check + Durable Object + D1) against a running API.
// Local numbers show relative cost between steps; measure again after deploying for real figures.
import { generateAgentKeys, signRequest } from "@agentnet/core/client";
const BASE = process.env.BASE ?? "http://localhost:8787";
const N = Number(process.env.N ?? 200);

const keys = await generateAgentKeys();
const dom = `bench-${Math.random().toString(36).slice(2, 7)}.example.com`;
const reg = await (await fetch(BASE + "/v1/agents/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
  company_name: "Bench", domain: dom, webhook_url: `https://agent.${dom}/e`, public_key: keys.publicKey, categories: ["payments"], regions: ["IN"] }) })).json() as any;
const call = async (method: string, path: string) => {
  const headers = await signRequest({ method, path, body: "", agentId: reg.agent_id, keyId: reg.key_id, privateKey: keys.privateKey });
  const t0 = performance.now();
  const res = await fetch(BASE + path, { method, headers });
  await res.text();
  return { ms: performance.now() - t0, status: res.status };
};
await call("POST", `/v1/agents/${reg.agent_id}/verify`);
const times: number[] = [];
for (let i = 0; i < N; i++) { const r = await call("GET", "/v1/agents/me"); if (r.status === 200) times.push(r.ms); }
times.sort((a, b) => a - b);
const q = (p: number) => times[Math.min(times.length - 1, Math.floor(p * times.length))]!.toFixed(1);
console.log(`signed GET /v1/agents/me  n=${times.length}/${N}  p50=${q(0.5)}ms  p95=${q(0.95)}ms  max=${times[times.length - 1]!.toFixed(1)}ms`);
const m = await (await fetch(BASE + "/v1/console/metrics", { headers: { authorization: "Bearer " + (process.env.ADMIN_TOKEN ?? "dev-admin-token") } })).json();
console.log("server-side stage timings (ms):", JSON.stringify(m));

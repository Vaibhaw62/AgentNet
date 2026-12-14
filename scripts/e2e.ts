// Full-flow test: needs `pnpm dev:offline` (or `pnpm dev`) AND `pnpm sim` running.
const SIM = process.env.SIM ?? "http://localhost:9000";
const BASE = process.env.BASE ?? "http://localhost:8787";
const ADMIN = process.env.ADMIN_TOKEN ?? "dev-admin-token";
const rows: Array<{ test: string; result: string; detail: string }> = [];
const check = (test: string, ok: boolean, detail = "") => { rows.push({ test, result: ok ? "PASS" : "FAIL", detail: detail.slice(0, 100) }); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function sim(method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(SIM + path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return res.json();
}
async function waitFor<T>(fn: () => Promise<T | null | false>, ms = 30000): Promise<T | null> {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(400); }
  return null;
}
const routesOf = async (agent: string, id: string): Promise<any[]> => (await sim("GET", `/sim/${agent}/offer/${id}`)).routes ?? [];
const byName = (routes: any[], n: string) => routes.find((r) => r.recipient === n);
const allIn = (routes: any[], statuses: string[]) => routes.length > 0 && routes.every((r) => statuses.includes(r.status));

// Live hub: collect what the console would see.
const seen: string[] = [];
try {
  const ws = new WebSocket(BASE.replace(/^http/, "ws") + `/v1/console/ws?token=${encodeURIComponent(ADMIN)}`);
  ws.onmessage = (m) => seen.push(JSON.parse(String(m.data)).type);
  await sleep(700);
} catch { /* reported below */ }

const agents = await sim("GET", "/sim/agents");
check("6 mock agents booted", agents.length === 6, agents.map((a: any) => a.name).join(","));

// ---- 1. Swiggy publishes a food offer: routed, matched, acknowledged
const pub = await sim("POST", "/sim/swiggy/publish", { clientRef: "e2e-" + Date.now() });
check("swiggy publish -> 201", pub.status === 201, JSON.stringify(pub.json).slice(0, 80));
const offerId: string = pub.json.id;
const settled = await waitFor(async () => { const r = await routesOf("swiggy", offerId); return allIn(r, ["ALIGNED", "COUNTERED", "DECLINED"]) ? r : null; });
check("all recipients answered", !!settled, JSON.stringify((await routesOf("swiggy", offerId)).map((r) => `${r.recipient}:${r.status}`)));
const routes1 = settled ?? (await routesOf("swiggy", offerId));
console.log("routing scores:", routes1.map((r) => `${r.recipient} ${Number(r.score).toFixed(2)} ${r.status}`).join(" | "));
check("routed to PhonePe", !!byName(routes1, "PhonePe"));
check("routed to Flipkart", !!byName(routes1, "Flipkart"));
check("NOT routed to Bajaj Auto (irrelevant industry)", !byName(routes1, "Bajaj Auto"));
check("PhonePe countered with its own cashback", byName(routes1, "PhonePe")?.status === "COUNTERED" && /50/.test(JSON.stringify(byName(routes1, "PhonePe")?.counter)), JSON.stringify(byName(routes1, "PhonePe")?.counter));
check("Flipkart aligned", byName(routes1, "Flipkart")?.status === "ALIGNED");
check("Flipkart agent applied the promo", (await sim("GET", "/sim/flipkart/state")).promos?.[offerId]?.status === "applied");

// ---- 2. Amendment: every recipient must acknowledge the NEW version
const am = await sim("POST", "/sim/swiggy/amend", { offerId, baseVersion: 1, terms: { value: 8 } });
check("amend -> v2", am.status === 200 && am.json.version === 2, JSON.stringify(am.json).slice(0, 80));
const acked2 = await waitFor(async () => { const r = await routesOf("swiggy", offerId); return r.filter((x) => x.status !== "DECLINED").every((x) => x.acked_version === 2) ? r : null; });
check("all recipients acknowledged v2", !!acked2);
check("Flipkart agent now holds v2 / value 8", (await sim("GET", "/sim/flipkart/state")).promos?.[offerId]?.version === 2 && (await sim("GET", "/sim/flipkart/state")).promos?.[offerId]?.value === 8);

// ---- 3. Revoke: wound down and acknowledged
const rv = await sim("POST", "/sim/swiggy/revoke", { offerId });
check("revoke -> REVOKED", rv.json?.state === "REVOKED");
const closed = await waitFor(async () => { const r = await routesOf("swiggy", offerId); return r.filter((x) => x.status !== "DECLINED").every((x) => x.status === "CLOSED") ? r : null; });
check("all recipients acknowledged the revoke", !!closed);
check("Flipkart agent removed the promo", (await sim("GET", "/sim/flipkart/state")).promos?.[offerId]?.status === "ended");

// ---- 4. Reverse flow: Paytm UPI cashback offered to merchants
const pay = await sim("POST", "/sim/paytm/publish", { clientRef: "e2e-paytm-" + Date.now() });
check("paytm publish -> 201", pay.status === 201, JSON.stringify(pay.json).slice(0, 80));
const payRoutes = await waitFor(async () => { const r = await routesOf("paytm", pay.json.id); return allIn(r, ["ALIGNED", "COUNTERED", "DECLINED"]) ? r : null; });
console.log("paytm routing:", (payRoutes ?? []).map((r: any) => `${r.recipient} ${Number(r.score).toFixed(2)} ${r.status}`).join(" | "));
check("paytm offer reached Swiggy and Flipkart", !!payRoutes && !!byName(payRoutes, "Swiggy") && !!byName(payRoutes, "Flipkart"));
check("Swiggy agent applied the Paytm UPI offer", (await sim("GET", "/sim/swiggy/state")).promos?.[pay.json.id]?.status === "applied");

// ---- 5. Fail-safe: a recipient that never acknowledges is suspended
await sim("POST", "/sim/flipkart/mode", { mode: "silent" });
const pub2 = await sim("POST", "/sim/swiggy/publish", { clientRef: "e2e-silent-" + Date.now() });
const susp = await waitFor(async () => { const r = await routesOf("swiggy", pub2.json.id); return byName(r, "Flipkart")?.status === "SUSPENDED" ? r : null; }, 45000);
check("silent Flipkart agent -> SUSPENDED (fail-safe)", !!susp);
check("PhonePe still countered normally", byName(await routesOf("swiggy", pub2.json.id), "PhonePe")?.status === "COUNTERED");
await sim("POST", "/sim/flipkart/mode", { mode: "normal" });

// ---- 6. Attack lab
for (const a of ["replay", "tamper", "forged", "stale", "impersonate", "foreign_webhook", "unverified_publish", "bad_offer"]) {
  const r = await sim("POST", `/sim/attack/${a}`);
  check(`attack blocked: ${r.attack}`, r.blocked === true, `expected ${r.expected}, got ${r.got}`);
}

// ---- 7. Timed expiry reaches every recipient
const short = await sim("POST", "/sim/swiggy/publish", { durationSeconds: 7, clientRef: "e2e-short-" + Date.now() });
check("short offer published", short.status === 201, JSON.stringify(short.json).slice(0, 80));
const expired = await waitFor(async () => { const r = await routesOf("swiggy", short.json.id); const live = r.filter((x) => !["DECLINED", "SUSPENDED"].includes(x.status)); return live.length && live.every((x) => x.status === "CLOSED") ? r : null; }, 45000);
check("expiry delivered and acknowledged by every live recipient", !!expired);

// ---- 8. Live hub + console API
check("live hub streamed offer, route, delivery and ack events", ["offer.published", "route.created", "delivery.sent", "ack.received", "offer.expired"].every((t) => seen.includes(t)), [...new Set(seen)].join(","));
const chain = (await (await fetch(`${BASE}/v1/console/state`, { headers: { authorization: "Bearer " + ADMIN } })).json()) as any;
check("console state lists 6+ agents and the offers", chain.agents.length >= 6 && chain.offers.length >= 3, `${chain.agents.length} agents, ${chain.offers.length} offers`);
const metrics = (await (await fetch(`${BASE}/v1/console/metrics`, { headers: { authorization: "Bearer " + ADMIN } })).json()) as any;
console.log("stage timings (ms):", JSON.stringify(metrics));

console.table(rows);
process.exit(rows.every((r) => r.result === "PASS") ? 0 : 1);

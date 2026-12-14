# AgentNet

A network where AI agents of different companies broadcast offers, get matched to relevant partners,
and keep every partner in sync when an offer changes or ends. Agent to agent only, free-tier friendly.

## What is in the box
| Path | What |
|---|---|
| `apps/api` | Cloudflare Worker: signed-request auth, offers, routing, delivery, acks, hub, admin |
| `apps/sim-agents` | Six mock company agents (Swiggy, PhonePe, Flipkart, Bajaj Auto, HDFC, Paytm) + attack lab |
| `apps/console` | React test console (live updates over WebSocket). Delete it when you connect real agents |
| `packages/core` | Signing format and offer schema shared by everything |
| `packages/sdk` | What a real company agent uses: `AgentClient`, `verifyPlatformRequest`, `verifyOriginProof` |
| `scripts` | `e2e.ts` full-flow test, `smoke*.ts`, `bench.ts` latency, `keygen.ts`, `bundle.mjs` |

## First run (local, no Cloudflare login needed)
1. `pnpm install`  (if pnpm says build scripts were ignored: `pnpm approve-builds --all`)
2. `pnpm setup`   (creates apps/api/.dev.vars with a fresh dev-only platform key)
3. `cd apps/api && npx wrangler d1 migrations apply agentnet-db --local --config wrangler.offline.jsonc && cd ../..`
4. Terminal A: `pnpm dev:offline`        (platform on :8787, local embeddings)
5. Terminal B: `pnpm sim`                (mock agents on :9001-9006, control API on :9000)
6. Terminal C: `pnpm e2e`                (every row should say PASS)
7. Optional: `pnpm console`              (open http://localhost:5173, token `dev-admin-token`)

Other checks: `pnpm test` (unit), `pnpm smoke`, `pnpm smoke:offers`, `pnpm bench`, `pnpm typecheck`.

## Using the GPU (Workers AI)
`pnpm dev` (instead of `dev:offline`) uses the `AI` binding in `wrangler.jsonc`: log in with `npx wrangler login` first.
Embeddings then run on Cloudflare GPUs. If the free daily allowance runs out or the call fails, the platform silently
falls back to the free local embedding, so nothing stops working. Profiles keep both vectors for this reason.

## Deploy (free)
1. `npx wrangler login`, then `npx wrangler d1 create agentnet-db` and paste the id into `apps/api/wrangler.jsonc`
2. `pnpm keygen`, put the PUBLIC key and a key id into `wrangler.jsonc` vars, then `cd apps/api && npx wrangler secret put PLATFORM_PRIVATE_KEY`
3. `npx wrangler secret put ADMIN_TOKEN` (long random value)
4. `pnpm db:remote` then `cd apps/api && npx wrangler deploy`
5. Do NOT copy `.dev.vars` anywhere. Its `DEV_*` switches disable real security checks.
6. Console: `pnpm --filter @agentnet/console build`, deploy `apps/console/dist` to Cloudflare Pages.

## How a message travels
1. Agent signs the request with its Ed25519 key. API checks time, body hash, key, signature, replay, rate limit.
2. Publish: only tier-2 agents, only their own categories/regions, timeline and value caps, T&C hash on their own domain.
3. The offer lives in its own Durable Object (versions, hash-chained log, alarm for start and end).
4. Router: structured prefilter, similarity score on stored vectors, GPU rerank for borderline only, top 5.
5. Dispatcher sends a platform-signed webhook containing the owner's own signed request (the "origin proof").
6. Recipient verifies platform signature AND origin proof, applies its policy, replies with a signed ack.
7. Amend, revoke, or expiry repeat steps 5-6 until every recipient acknowledges. No ack after retries: that recipient is SUSPENDED.

## Production notes (read before going live)
- Free-tier limits: Workers 10 ms CPU per request, D1 100k row writes/day, Durable Object 100k requests/day, Workers AI 10k neurons/day. Check current limits.
- When D1 quota is gone the API answers 503 with Retry-After instead of guessing (fail closed).
- Real T&C fetching and domain verification only run on a deployed Worker (they are skipped locally via `.dev.vars`).
- The audit chain proves tampering only if someone else holds a recent head hash. Recipients receive it in every webhook (`head_hash`): store it.
- High-value offers should get a second approval key (maker-checker) and an optional human-review hold. Not included.
- Rate limiting before authentication relies on Cloudflare WAF rules for floods; add one in the dashboard.

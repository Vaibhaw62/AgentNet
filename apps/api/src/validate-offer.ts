import { constantTimeEqual, type OfferTerms } from "@agentnet/core";
import type { Env } from "./types";
import { webhookProblem } from "./lib";
import { fetchSha256 } from "./tnc";

export interface Owner {
  domain: string;
  categories: string[];
  regions: string[];
}

const MAX_PERCENT = 70;
const MAX_FLAT = 50_000;
const MAX_DURATION = 90 * 86_400;

export async function loadOwner(env: Env, agentId: string): Promise<Owner | null> {
  const r = await env.DB.prepare("SELECT domain, categories, regions FROM agents WHERE id = ?")
    .bind(agentId)
    .first<{ domain: string; categories: string; regions: string }>();
  if (!r) return null;
  return { domain: r.domain, categories: JSON.parse(r.categories), regions: JSON.parse(r.regions) };
}

// Gates 2-4: schema is already checked by zod; this does authorization, sanity and the T&C hash.
// Returns ALL problems at once so the agent can fix them in one go.
export async function offerProblems(
  t: OfferTerms,
  owner: Owner,
  env: Env,
  now: number,
  existingFrom?: number, // set when amending: an unchanged start date is not "backdating"
): Promise<string[]> {
  const p: string[] = [];

  // Authorization: only things this agent registered for.
  if (!owner.categories.includes(t.category)) p.push(`category "${t.category}" is not registered for this agent`);
  const badRegions = t.regions.filter((r) => !owner.regions.includes(r));
  if (badRegions.length) p.push(`regions not registered for this agent: ${badRegions.join(", ")}`);

  // Timeline.
  const minDuration = env.DEV_SHORT_OFFERS === "true" ? 5 : 3600;
  if (t.valid_until <= t.valid_from) p.push("valid_until must be after valid_from");
  if (t.valid_until <= now) p.push("offer has already expired");
  if (t.valid_from !== existingFrom && t.valid_from < now - 300) p.push("valid_from is in the past (backdating is not allowed)");
  const duration = t.valid_until - t.valid_from;
  if (duration > 0 && duration < minDuration) p.push(`offer must run at least ${minDuration} seconds`);
  if (duration > MAX_DURATION) p.push("offer may not run longer than 90 days");

  // Value sanity: a percentage offer must be capped, so liability is bounded.
  const isPercent = t.kind.endsWith("_percent");
  if (isPercent) {
    if (t.value > MAX_PERCENT) p.push(`percentage may not exceed ${MAX_PERCENT}`);
    if (t.max_benefit === undefined) p.push("percentage offers must set max_benefit");
  } else if (t.value > MAX_FLAT) {
    p.push(`flat amount may not exceed ${MAX_FLAT}`);
  }

  // T&C must live on the owner's own verified domain.
  const urlProblem = webhookProblem(t.tnc_url, owner.domain, "tnc_url");
  if (urlProblem) p.push(urlProblem);

  // Only touch the network when everything cheap has passed, and only for a URL we already approved.
  if (p.length === 0 && env.DEV_SKIP_TNC_CHECK !== "true") {
    const actual = await fetchSha256(t.tnc_url);
    if (actual === null) p.push("tnc_url could not be fetched");
    else if (!constantTimeEqual(actual, t.tnc_sha256)) p.push("tnc_sha256 does not match the document at tnc_url");
  }
  return p;
}

import { toB64url } from "@agentnet/core";

export const DOMAIN_RE = /^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function randomId(prefix: string, bytes = 12): string {
  return `${prefix}_${toB64url(crypto.getRandomValues(new Uint8Array(bytes)))}`;
}

// The webhook must live on the company's own (to-be-verified) domain.
// This blocks "register Swiggy's domain but send callbacks to my server" and basic SSRF targets.
export function webhookProblem(raw: string, domain: string, label = "webhook_url", allowLocal = false): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return `${label} is not a valid URL`;
  }
  if (allowLocal && (u.hostname === "localhost" || u.hostname === "127.0.0.1")) return null; // dev only
  if (u.protocol !== "https:") return `${label} must use https`;
  if (u.username || u.password) return `${label} must not contain credentials`;
  if (u.port) return `${label} must use the default https port`;
  const host = u.hostname.toLowerCase();
  if (host.startsWith("[") || /^\d+\.\d+\.\d+\.\d+$/.test(host)) return `${label} must not be an IP address`;
  if (host !== domain && !host.endsWith("." + domain)) return `${label} host must be the registered domain or a subdomain`;
  return null;
}

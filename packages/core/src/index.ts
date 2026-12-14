// Shared by the API (verify side) and the SDK (sign side).
// Uses only WebCrypto, so it runs unchanged in Workers, Node 20+ and browsers.

export * from "./canonical";
export * from "./offer";
export * from "./proof";

export const HEADER = {
  agentId: "x-agent-id",
  keyId: "x-key-id",
  timestamp: "x-timestamp",
  nonce: "x-nonce",
  digest: "x-content-digest",
  signature: "x-signature",
} as const;

export const MAX_SKEW_SECONDS = 300;
export const SIGNING_VERSION = "AGENTNET-V1";

const enc = new TextEncoder();

export function toB64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromB64url(str: string): Uint8Array<ArrayBuffer> {
  const pad = "=".repeat((4 - (str.length % 4)) % 4);
  const bin = atob(str.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function sha256B64url(data: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", enc.encode(data));
  return toB64url(new Uint8Array(hash));
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export interface SigningParts {
  method: string;
  pathWithQuery: string;
  timestamp: string;
  nonce: string;
  digest: string;
  agentId: string;
  keyId: string;
}

// Every field that matters is inside the signed string, so none can be swapped.
export function buildSigningString(p: SigningParts): string {
  return [
    SIGNING_VERSION,
    p.method.toUpperCase(),
    p.pathWithQuery,
    p.timestamp,
    p.nonce,
    p.digest,
    p.agentId,
    p.keyId,
  ].join("\n");
}

export async function verifySignature(
  publicKeyRaw: Uint8Array<ArrayBuffer>,
  signingString: string,
  signatureB64url: string,
): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey("raw", publicKeyRaw, { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify(
      { name: "Ed25519" },
      key,
      fromB64url(signatureB64url),
      enc.encode(signingString),
    );
  } catch {
    return false;
  }
}

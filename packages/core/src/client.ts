// Agent-side helpers (used by the SDK, mock agents and the smoke test).
// The API never imports this file.
import { HEADER, buildSigningString, fromB64url, sha256B64url, toB64url } from "./index";

const enc = new TextEncoder();

export async function generateAgentKeys(): Promise<{ publicKey: string; privateKey: string }> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const pub = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const priv = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  return { publicKey: toB64url(pub), privateKey: toB64url(priv) };
}

export interface SignOptions {
  method: string;
  path: string; // path + query exactly as sent, e.g. "/v1/agents/me"
  body: string; // raw body text ("" for GET)
  agentId: string;
  keyId: string;
  privateKey: string; // base64url pkcs8
  timestamp?: string; // override (used by the attack lab to forge stale requests)
  nonce?: string; // override (used by the attack lab)
}

export async function signRequest(o: SignOptions): Promise<Record<string, string>> {
  const key = await crypto.subtle.importKey("pkcs8", fromB64url(o.privateKey), { name: "Ed25519" }, false, ["sign"]);
  const timestamp = o.timestamp ?? Math.floor(Date.now() / 1000).toString();
  const nonce = o.nonce ?? toB64url(crypto.getRandomValues(new Uint8Array(16)));
  const digest = await sha256B64url(o.body);
  const signingString = buildSigningString({
    method: o.method,
    pathWithQuery: o.path,
    timestamp,
    nonce,
    digest,
    agentId: o.agentId,
    keyId: o.keyId,
  });
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, key, enc.encode(signingString)));
  return {
    "content-type": "application/json",
    [HEADER.agentId]: o.agentId,
    [HEADER.keyId]: o.keyId,
    [HEADER.timestamp]: timestamp,
    [HEADER.nonce]: nonce,
    [HEADER.digest]: digest,
    [HEADER.signature]: toB64url(sig),
  };
}

import { describe, expect, it } from "vitest";
import { buildSigningString, fromB64url, sha256B64url, toB64url, verifySignature, HEADER } from "../src/index";
import { generateAgentKeys, signRequest } from "../src/client";

async function signedFor(body: string) {
  const keys = await generateAgentKeys();
  const headers = await signRequest({
    method: "POST", path: "/v1/test", body, agentId: "agt_1", keyId: "key_1", privateKey: keys.privateKey,
  });
  return { keys, headers };
}

function signingStringFrom(h: Record<string, string>, body: Promise<string> | string, digest: string) {
  return buildSigningString({
    method: "POST", pathWithQuery: "/v1/test",
    timestamp: h[HEADER.timestamp]!, nonce: h[HEADER.nonce]!, digest,
    agentId: "agt_1", keyId: "key_1",
  });
}

describe("core signing", () => {
  it("base64url round-trips", () => {
    const bytes = new Uint8Array([0, 1, 250, 251, 252, 253, 254, 255]);
    expect(Array.from(fromB64url(toB64url(bytes)))).toEqual(Array.from(bytes));
  });

  it("accepts a valid signature", async () => {
    const body = JSON.stringify({ hello: "world" });
    const { keys, headers } = await signedFor(body);
    const digest = await sha256B64url(body);
    expect(headers[HEADER.digest]).toBe(digest);
    const ok = await verifySignature(fromB64url(keys.publicKey), signingStringFrom(headers, body, digest), headers[HEADER.signature]!);
    expect(ok).toBe(true);
  });

  it("rejects a tampered body (digest changes)", async () => {
    const { keys, headers } = await signedFor("original");
    const tamperedDigest = await sha256B64url("tampered");
    const ok = await verifySignature(fromB64url(keys.publicKey), signingStringFrom(headers, "tampered", tamperedDigest), headers[HEADER.signature]!);
    expect(ok).toBe(false);
  });

  it("rejects a signature from a different key", async () => {
    const { headers } = await signedFor("x");
    const other = await generateAgentKeys();
    const digest = await sha256B64url("x");
    const ok = await verifySignature(fromB64url(other.publicKey), signingStringFrom(headers, "x", digest), headers[HEADER.signature]!);
    expect(ok).toBe(false);
  });

  it("rejects a changed path", async () => {
    const { keys, headers } = await signedFor("x");
    const digest = await sha256B64url("x");
    const s = buildSigningString({
      method: "POST", pathWithQuery: "/v1/other", timestamp: headers[HEADER.timestamp]!,
      nonce: headers[HEADER.nonce]!, digest, agentId: "agt_1", keyId: "key_1",
    });
    expect(await verifySignature(fromB64url(keys.publicKey), s, headers[HEADER.signature]!)).toBe(false);
  });
});

import { toB64url } from "@agentnet/core";

// Fetch a document and return its SHA-256 (base64url). Null on any problem.
// Callers must have checked the URL host first; this never follows redirects and caps the size.
export async function fetchSha256(url: string, maxBytes = 262_144): Promise<string | null> {
  try {
    const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(4000) });
    if (res.status !== 200 || !res.body) return null;
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    const all = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      all.set(c, off);
      off += c.length;
    }
    return toB64url(new Uint8Array(await crypto.subtle.digest("SHA-256", all)));
  } catch {
    return null;
  }
}

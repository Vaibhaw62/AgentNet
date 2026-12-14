// Prints a fresh platform signing key pair for PRODUCTION.
import { generateAgentKeys } from "@agentnet/core/client";
const k = await generateAgentKeys();
console.log("Put the PUBLIC key into apps/api/wrangler.jsonc (vars.PLATFORM_PUBLIC_KEY), set PLATFORM_KEY_ID to a new id, and store the PRIVATE key as a secret:\n");
console.log("PLATFORM_PUBLIC_KEY=" + k.publicKey);
console.log("PLATFORM_PRIVATE_KEY=" + k.privateKey + "   <- run: npx wrangler secret put PLATFORM_PRIVATE_KEY   (never commit this)");

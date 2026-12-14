// Creates apps/api/.dev.vars with a freshly generated platform key pair (never committed, see .gitignore).
import fs from "node:fs";
import { generateAgentKeys } from "@agentnet/core/client";

const example = "apps/api/.dev.vars.example";
const target = "apps/api/.dev.vars";
if (fs.existsSync(target) && !process.argv.includes("--force")) {
  console.log(`${target} already exists, leaving it alone (use --force to regenerate)`);
  process.exit(0);
}
const k = await generateAgentKeys();
fs.writeFileSync(
  target,
  fs.readFileSync(example, "utf8").replace("PLATFORM_PUBLIC_KEY=__FILLED_BY_PNPM_SETUP__", `PLATFORM_PUBLIC_KEY=${k.publicKey}`).replace("PLATFORM_PRIVATE_KEY=__FILLED_BY_PNPM_SETUP__", `PLATFORM_PRIVATE_KEY=${k.privateKey}`),
);
console.log(`wrote ${target} with a new dev-only platform key`);

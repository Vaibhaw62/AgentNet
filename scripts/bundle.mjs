// Packs the whole project into ONE self-extracting file:  node scripts/bundle.mjs  ->  agentnet-full.mjs
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const SKIP = new Set(["node_modules", ".wrangler", "dist", ".git", "pnpm-lock.yaml", ".dev.vars", ".sim-keys.json", ".devkeys.json", "agentnet-full.mjs"]);

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (SKIP.has(e.name) || e.name.endsWith(".zip")) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}
const esc = (s) => s.replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/\$\{/g, "\\${");

const files = walk(root).map((f) => path.relative(root, f).split(path.sep).join("/"));
let out = `#!/usr/bin/env node
// =====================================================================
// AgentNet: the complete project in ONE file (${files.length} files).
//
//   node agentnet-full.mjs            -> creates ./agentnet
//   node agentnet-full.mjs my-folder  -> creates ./my-folder
//   add --force to overwrite files that already exist
//
// Then: cd into the folder and follow README.md (pnpm install, ...).
// Every file below is ordinary source code between backticks. You can
// read or copy any of it directly from this file.
// =====================================================================
import fs from "node:fs";
import path from "node:path";

const FILES = {
`;
for (const rel of files) out += `${JSON.stringify(rel)}: \`${esc(fs.readFileSync(path.join(root, rel), "utf8"))}\`,\n\n`;
out += `};

const args = process.argv.slice(2);
const force = args.includes("--force");
const target = path.resolve(args.find((a) => !a.startsWith("--")) ?? "agentnet");
let written = 0, skipped = 0;
for (const [rel, text] of Object.entries(FILES)) {
  const dest = path.join(target, rel);
  if (fs.existsSync(dest) && !force) { skipped++; continue; }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, text);
  written++;
}
console.log(\`AgentNet: wrote \${written} files to \${target}\${skipped ? \` (skipped \${skipped} that already exist; use --force to overwrite)\` : ""}\`);
console.log("Next: cd " + path.relative(process.cwd(), target) + "  then follow README.md");
`;
fs.writeFileSync(path.join(root, "agentnet-full.mjs"), out);
console.log(`bundled ${files.length} files, ${(out.length / 1024).toFixed(0)} KB`);

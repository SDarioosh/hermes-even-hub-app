#!/usr/bin/env node
// Build a sideloadable .ehpk for YOUR bridge address.
//
// Even Hub only lets a packaged app reach origins listed in its manifest, and wildcards are not
// supported, so the package is tied to one bridge URL (normally wss://<machine>.<tailnet>.ts.net:8443).
//
// Usage: npm run pack -- wss://<machine>.<tailnet>.ts.net:8443
//    or: BRIDGE_URL=wss://... npm run pack
// Gatekeeper (optional) is whitelisted at https://<bridge machine>:8446 unless you give another
// URL as a second argument (or GATEKEEPER_URL), or "off" to leave it out.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { networkWhitelist, packGatekeeperUrl } from "./whitelist.mjs";

function readEnvFile(path) {
  if (!existsSync(path)) return {};
  const out = {};
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}

const env = { ...readEnvFile(".env"), ...readEnvFile(".env.production"), ...readEnvFile(".env.local"), ...readEnvFile(".env.production.local") };
for (const key of ["VITE_BRIDGE_TOKEN", "VITE_BRIDGE_AUTOCONNECT"]) {
  if (env[key] || process.env[key]) {
    console.error(
      `Refusing to pack: ${key} is set, and Vite would bake it into the package.\n` +
        "Remove it from .env.local (enter the bridge URL and token on the phone instead), then run pack again."
    );
    process.exit(1);
  }
}

const raw = process.argv[2] || process.env.BRIDGE_URL || "";
// Optional: the Gatekeeper URL, so the app may reach it once paired. Unpaired, the app never
// connects to it. Defaults to the bridge's machine on port 8446; "off" leaves it out.
const gatekeeperRaw = packGatekeeperUrl(raw, process.argv[3] || process.env.GATEKEEPER_URL || env.GATEKEEPER_URL || "");
let whitelist;
try {
  const out = networkWhitelist(raw, gatekeeperRaw);
  whitelist = out.whitelist;
  for (const w of out.warnings) console.error(w);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

const manifest = JSON.parse(readFileSync("app.json", "utf8"));
manifest.permissions.find((p) => p.name === "network").whitelist = whitelist;
// Written next to app.json (and gitignored) so your tailnet name never lands in a commit.
writeFileSync("app.local.json", `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`network whitelist: ${whitelist.join(", ")}`);

// On Windows npx and npm are .cmd shims, which Node only starts through a shell.
const run = (cmd, args) => execFileSync(cmd, args, { stdio: "inherit", shell: process.platform === "win32" });
run("npm", ["run", "build"]);
run("npx", ["evenhub", "pack", "app.local.json", "dist", "-o", "hermes.ehpk"]);
console.log("Built hermes.ehpk");

// APP-01: a release bundle holds no mock data and no dev token store, and is built for the API.
// Usage: node scripts/check-dist-no-dev.mjs [distDir]   (default: dist). Run after `vite build` without VITE_FG_DEV=1.
// The markers are fake values of apps/web/src/lib/data/fixtures and the key of src/lib/dev-token-vault.ts.
// Nor the staging pass: FG_STAGING_PASS's value when it is set, and no 64-hex string at all (never printed).
// X1: nor the texts of the other apps (`@fastgo/i18n/client` is what this one carries).
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnv } from "vite";
import { groupsIn } from "@fastgo/i18n/foreign-texts";
import { isStagingPass } from "@fastgo/native/staging-pass";

const FORBIDDEN = [
  ["the dev token store", "fg-client-dev-token"],
  ["the fixture SMS codes", "482615"],
  ["the fixture password", "fastgo-demo-2026"],
  ["the fixture orders", "impasse Maquette"],
  ["the fixture recipient link", "Fx7kM2qPzR9tLw3NvB8cYa"],
];
/** The data domains of a release build (vite.config.ts): without them the app would be on the mock. */
const REQUIRED = "auth,orders,pricing,account";

const dist = path.resolve(process.argv[2] ?? "dist");
const assets = path.join(dist, "assets");

let files;
try {
  files = readdirSync(assets).filter((name) => name.endsWith(".js"));
} catch {
  console.error(
    `check-dist-no-dev: cannot read ${assets}. Build first (pnpm --filter @fastgo/client build).`,
  );
  process.exit(2);
}
if (files.length === 0) {
  console.error(`check-dist-no-dev: no .js file in ${assets}: nothing was checked.`);
  process.exit(2);
}
const texts = files.map((name) => [name, readFileSync(path.join(assets, name), "utf8")]);
const problems = [];
for (const [what, marker] of FORBIDDEN) {
  const found = texts.filter(([, text]) => text.includes(marker)).map(([name]) => name);
  if (found.length > 0) problems.push(`${what} is in the bundle (${found.join(", ")})`);
}
/** Only the back office and the shop plugin show them; this app does show a few texts of the driver app. */
const FOREIGN_GROUPS = ["backoffice", "woocommercePlugin"];
const foreign = texts.flatMap(([name, text]) =>
  groupsIn(text, FOREIGN_GROUPS).map((group) => `${group} (${name})`),
);
if (foreign.length > 0)
  problems.push(
    `the texts of other apps are in the bundle: ${foreign.join(", ")} (import @fastgo/i18n/client, never the whole catalogue)`,
  );
// APP-01: the value known here (shell or .env.local), and any quoted 64-hex string, for a pass this machine does not know.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pass = loadEnv("production", root, "FG_").FG_STAGING_PASS;
const holdsPass = (text) =>
  (pass && isStagingPass(pass) && text.includes(pass)) || /(["'`])[0-9a-f]{64}\1/.test(text);
const withPass = texts.filter(([, text]) => holdsPass(text)).map(([name]) => name);
if (withPass.length > 0)
  problems.push(`a staging pass (a 64-hex string) is in the bundle (${withPass.join(", ")})`);
if (!texts.some(([, text]) => text.includes(REQUIRED)))
  problems.push(`the bundle is not built for the API (no "${REQUIRED}")`);
if (problems.length > 0) {
  console.error(
    `check-dist-no-dev: ${problems.join("; ")}. Was it built with VITE_FG_DEV=1 or VITE_FG_MOCK=1?`,
  );
  process.exit(1);
}
console.log(
  `check-dist-no-dev: ${files.length} file(s) checked, no mock data, no dev token store, no text of another app.`,
);

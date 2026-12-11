// GH-49 S2: a production bundle must not hold the dev-only enrolment screen (it marks a device as known without a PIN).
// Usage: node scripts/check-dist-no-dev.mjs [distDir]   (default: dist). Run after `vite build` without VITE_FG_DEV=1.
// The markers are `DEV_SCREEN_MARKER` of src/screens/dev.tsx and `DEV_OFFER_TOOL_MARKER` of src/lib/data/mock/dev-offers.ts (the
// "send a new offer" tool, which is built from the dev screen only). The catalogs are bundled whole, so a catalog text would always be found.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const MARKERS = [
  ["the dev enrolment screen", "fg-driver-dev-enrolment-screen"],
  ["the dev offer tool", "fg-driver-dev-offer-tool"],
];
const dist = path.resolve(process.argv[2] ?? "dist");
const assets = path.join(dist, "assets");

let files;
try {
  files = readdirSync(assets).filter((name) => name.endsWith(".js"));
} catch {
  console.error(
    `check-dist-no-dev: cannot read ${assets}. Build first (pnpm --filter @fastgo/driver build).`,
  );
  process.exit(2);
}
if (files.length === 0) {
  console.error(`check-dist-no-dev: no .js file in ${assets}: nothing was checked.`);
  process.exit(2);
}
const leaks = [];
for (const [what, marker] of MARKERS) {
  const found = files.filter((name) =>
    readFileSync(path.join(assets, name), "utf8").includes(marker),
  );
  if (found.length > 0) leaks.push(`${what} (${found.join(", ")})`);
}
if (leaks.length > 0) {
  console.error(
    `check-dist-no-dev: dev-only code is in the bundle: ${leaks.join("; ")}. Was it built with VITE_FG_DEV=1, or is it reached from outside the gated dev screen of app.tsx?`,
  );
  process.exit(1);
}
console.log(
  `check-dist-no-dev: ${files.length} file(s) checked, no dev enrolment screen and no dev offer tool.`,
);

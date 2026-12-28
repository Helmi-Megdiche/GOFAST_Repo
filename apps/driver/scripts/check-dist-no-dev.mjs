// GH-49 S2: a production bundle must not hold the dev-only enrolment screen (it marks a device as known without a PIN).
// Usage: node scripts/check-dist-no-dev.mjs [distDir] [--api-auth]   (default: dist). Run after `vite build` without VITE_FG_DEV=1.
// The markers are `DEV_SCREEN_MARKER` of src/screens/dev.tsx and `DEV_OFFER_TOOL_MARKER` of src/lib/data/mock/dev-offers.ts (the
// "send a new offer" tool, which is built from the dev screen only).
// X1: nor the texts of the other apps (`@fastgo/i18n/driver` is what this one carries).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { groupsIn } from "@fastgo/i18n/foreign-texts";

const MARKERS = [
  ["the dev enrolment screen", "fg-driver-dev-enrolment-screen"],
  ["the dev offer tool", "fg-driver-dev-offer-tool"],
  ["the dev cash tool", "fg-driver-dev-cash-tool"],
];
// A build with `auth` in VITE_FG_API_DOMAINS (production) must not hold the fixture PINs either: pass --api-auth. The PINs are the strings of
// `src/lib/data/fixtures/drivers.ts`; they are fake, and the check looks for the `pin` property with each value. The fixture SMS code of
// the first launch is looked for the same way, on its `smsCode` property.
const apiAuth = process.argv.includes("--api-auth");
const PIN_PATTERNS = [/pin\s*:\s*["'`](2468|1357)["'`]/];
const SMS_PATTERNS = [/smsCode\s*:\s*["'`]730518["'`]/];
const dist = path.resolve(process.argv.slice(2).find((arg) => !arg.startsWith("--")) ?? "dist");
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
if (apiAuth) {
  const pins = files.filter((name) => {
    const text = readFileSync(path.join(assets, name), "utf8");
    return PIN_PATTERNS.some((pattern) => pattern.test(text));
  });
  if (pins.length > 0) leaks.push(`the fixture PINs (${pins.join(", ")})`);
  const codes = files.filter((name) => {
    const text = readFileSync(path.join(assets, name), "utf8");
    return SMS_PATTERNS.some((pattern) => pattern.test(text));
  });
  if (codes.length > 0) leaks.push(`the fixture SMS code (${codes.join(", ")})`);
}
/** Only the back office, the customer's app and the shop plugin show them. */
const FOREIGN_GROUPS = ["backoffice", "clientApp", "woocommercePlugin"];
const foreign = files.flatMap((name) =>
  groupsIn(readFileSync(path.join(assets, name), "utf8"), FOREIGN_GROUPS).map(
    (group) => `${group} (${name})`,
  ),
);
if (foreign.length > 0) {
  console.error(
    `check-dist-no-dev: the texts of other apps are in the bundle: ${foreign.join(", ")}. Import texts from @fastgo/i18n/driver, never the whole catalogue.`,
  );
  process.exit(1);
}
// ZC2: the service worker of the installed web app: there, and listing files of this build only, never anything of the API.
function checkServiceWorker() {
  let text;
  try {
    text = readFileSync(path.join(dist, "sw.js"), "utf8");
  } catch {
    return "sw.js is missing";
  }
  const list = /^const FILES = (\[.*\]);$/m.exec(text)?.[1];
  const urls = list === undefined ? [] : JSON.parse(list);
  if (!urls.includes("/")) return "sw.js holds no file list";
  const wrong = urls.filter(
    (url) =>
      url === "/v1" ||
      url.startsWith("/v1/") ||
      !existsSync(path.join(dist, url === "/" ? "index.html" : url)),
  );
  return wrong.length > 0
    ? `sw.js lists what is not a file of the build: ${wrong.join(", ")}`
    : null;
}
const broken = checkServiceWorker();
if (broken !== null) {
  console.error(`check-dist-no-dev: ${broken}.`);
  process.exit(1);
}
if (leaks.length > 0) {
  console.error(
    `check-dist-no-dev: dev-only code is in the bundle: ${leaks.join("; ")}. Was it built with VITE_FG_DEV=1, or is it reached from outside the gated dev screen of app.tsx?`,
  );
  process.exit(1);
}
console.log(
  `check-dist-no-dev: ${files.length} file(s) and sw.js checked, no dev enrolment screen, no dev offer tool, no dev cash tool and no text of another app${apiAuth ? ", no fixture PIN and no fixture SMS code" : ""}.`,
);

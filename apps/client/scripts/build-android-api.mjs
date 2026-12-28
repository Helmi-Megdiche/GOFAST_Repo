// APP-01: the Android DEV build on the real API (`pnpm --filter @fastgo/client android:apiapk`), then `cap sync android`.
// Needs VITE_FG_API_ORIGIN (shell or .env.local): https://host[:port], or http://localhost[:port] with `adb reverse`.
// FG_STAGING_PASS (same places), optional: the pass through staging's password wall. This DEV APK then holds it: do not pass it on.
// Node runs the tools' own entry files, so it works the same on Windows (no shell, no `.cmd`).
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnv } from "vite";
import { nativeApiOrigin } from "@fastgo/native/origin";
import { isStagingPass, STAGING_PASS_ERROR } from "@fastgo/native/staging-pass";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const env = loadEnv("production", root, ["VITE_", "FG_"]);
const raw = env.VITE_FG_API_ORIGIN;
if (nativeApiOrigin(raw, true) === null) {
  console.error(
    "build-android-api: set VITE_FG_API_ORIGIN to the API's origin, with no path or trailing slash: https://host[:port], or http://localhost[:port] with `adb reverse`.",
  );
  process.exit(1);
}
const pass = env.FG_STAGING_PASS;
if (pass && !isStagingPass(pass)) {
  console.error(`build-android-api: ${STAGING_PASS_ERROR}`);
  process.exit(1);
}
console.log(`build-android-api: this build carries ${pass ? "a" : "no"} staging pass.`);

const require = createRequire(import.meta.url);
/** Runs the `bin` of a dependency with this Node. */
function run(name, bin, args, env) {
  const manifest = require.resolve(`${name}/package.json`);
  const entry = path.join(path.dirname(manifest), require(manifest).bin[bin]);
  const { status } = spawnSync(process.execPath, [entry, ...args], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, ...env },
  });
  if (status !== 0) process.exit(status ?? 1);
}

run("vite", "vite", ["build", "--outDir", "dist-devapk"], {
  VITE_FG_DEV: "1",
  FG_SOURCEMAPS: "1",
  VITE_FG_MOCK: "",
});
// #32: the maps of this build stay here, so that the APK does not hold them.
const maps = path.join(root, "sourcemaps");
rmSync(maps, { recursive: true, force: true });
const mover = path.resolve(root, "../../packages/ui/scripts/move-sourcemaps.mjs");
if (
  spawnSync(process.execPath, [mover, maps, path.join(root, "dist-devapk")], { stdio: "inherit" })
    .status !== 0
)
  process.exit(1);
console.log(
  `build-android-api: keep ${maps} with this APK, to read the places of its error reports.`,
);
run("@capacitor/cli", "cap", ["sync", "android"], { FG_CAP_WEBDIR: "dist-devapk" });

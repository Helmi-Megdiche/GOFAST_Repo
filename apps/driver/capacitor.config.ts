import type { CapacitorConfig } from "@capacitor/cli";

/**
 * The folder Capacitor copies into the Android app. `dist` is the production build and the default. `dist-devapk` is the DEV APK
 * build (mock data, the dev enrolment screen): it is never written to `dist/` (RV-43). Anything else is a mistake, so it throws
 * and `cap sync` stops.
 */
export const WEB_DIRS = ["dist", "dist-devapk"] as const;
export function resolveWebDir(value: string | undefined): (typeof WEB_DIRS)[number] {
  if (value === undefined || value === "") return "dist";
  const found = WEB_DIRS.find((dir) => dir === value);
  if (found === undefined)
    throw new Error(`FG_CAP_WEBDIR must be one of ${WEB_DIRS.join(", ")} (got "${value}")`);
  return found;
}

// A plain constant: the app name of the store listing is not in the cahier, "GOFAST Livreur" is the working name (open question).
const config: CapacitorConfig = {
  appId: "tn.gofast.driver",
  appName: "GOFAST Livreur",
  webDir: resolveWebDir(process.env.FG_CAP_WEBDIR),
};

export default config;

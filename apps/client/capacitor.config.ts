import type { CapacitorConfig } from "@capacitor/cli";

/**
 * The folder Capacitor copies into the Android app. `dist` is the production build and the default. `dist-devapk` is the DEV APK
 * build, never written to `dist/` (RV-43). Anything else is a mistake, so it throws and `cap sync` stops.
 */
export const WEB_DIRS = ["dist", "dist-devapk"] as const;
export function resolveWebDir(value: string | undefined): (typeof WEB_DIRS)[number] {
  if (value === undefined || value === "") return "dist";
  const found = WEB_DIRS.find((dir) => dir === value);
  if (found === undefined)
    throw new Error(`FG_CAP_WEBDIR must be one of ${WEB_DIRS.join(", ")} (got "${value}")`);
  return found;
}

// The app id and the name are working names (PROVISIONAL): the store listing is not in the cahier.
const config: CapacitorConfig = {
  appId: "tn.gofast.client",
  appName: "Apex Delivery",
  webDir: resolveWebDir(process.env.FG_CAP_WEBDIR),
  // The debug log of Capacitor prints every plugin call, so every request and its token: never logged.
  loggingBehavior: "none",
  plugins: {
    // Android draws edge to edge: the SystemBars plugin writes the insets into `--safe-area-inset-*` (globals.css, as the driver app).
    SystemBars: { insetsHandling: "css" },
  },
};

export default config;

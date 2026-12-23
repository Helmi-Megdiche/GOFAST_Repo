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
  // LIV-02: the default bridge posts messages, which the WebView stops handling after about 5 minutes in the background, so no
  // position would reach the page. The legacy one evaluates script (capacitor-community/background-geolocation, README and issue 89).
  android: { useLegacyBridge: true },
  // The debug log of Capacitor prints every plugin event, so every position: personal data, never logged.
  loggingBehavior: "none",
  plugins: {
    // Android draws edge to edge. "css" makes Capacitor's SystemBars plugin write the real insets into `--safe-area-inset-*` on <html>
    // (globals.css reads them). With the default ("native") it writes nothing, and on the lead's test phone (Redmi 15C, Android 16)
    // `env(safe-area-inset-top)` read 0, so the top bar sat under the status bar.
    SystemBars: { insetsHandling: "css" },
  },
};

export default config;

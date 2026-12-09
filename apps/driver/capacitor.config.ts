import type { CapacitorConfig } from "@capacitor/cli";

// A plain constant: the app name of the store listing is not in the cahier, "GOFAST Livreur" is the working name (open question).
// There is no android/ folder yet: the native project is added by a later PR (npx cap add android).
const config: CapacitorConfig = {
  appId: "tn.gofast.driver",
  appName: "GOFAST Livreur",
  webDir: "dist",
};

export default config;

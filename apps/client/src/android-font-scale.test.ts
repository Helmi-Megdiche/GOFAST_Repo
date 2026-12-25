import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const main = path.resolve(import.meta.dirname, "../android/app/src/main");
const read = (file: string) => readFileSync(path.join(main, file), "utf8");

// By text only: no phone and no Android build runs here.
describe("APP-01 Android text size changed while the app is open", () => {
  it("APP-01 keeps the activity, so an order being written stays", () => {
    const changes = read("AndroidManifest.xml").match(/android:configChanges="([^"]+)"/)![1]!;
    expect(changes.split("|")).toContain("fontScale");
  });

  it("APP-01 gives the WebView the new size: it reads the phone's only when it is created", () => {
    const java = read("java/tn/gofast/client/MainActivity.java");
    expect(java).toContain("public void onConfigurationChanged(Configuration newConfig)");
    expect(java).toContain("super.onConfigurationChanged(newConfig);");
    expect(java).toContain("if (getBridge() == null) return;");
    expect(java).toContain("setTextZoom(Math.round(100 * newConfig.fontScale))");
  });
});

import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const manifest = readFileSync(
  path.resolve(import.meta.dirname, "../../android/app/src/main/AndroidManifest.xml"),
  "utf8",
);

describe("Android manifest", () => {
  it.each([
    ["INTERNET", "the API"],
    [
      "ACCESS_NETWORK_STATE",
      "T16 LIV-10: the WebView's `online` event, which sends the offline queue",
    ],
    ["CAMERA", "LIV-05: the label scan"],
    ["ACCESS_FINE_LOCATION", "LIV-02: positions"],
    ["ACCESS_COARSE_LOCATION", "LIV-02: positions"],
  ])("asks for %s (%s)", (name) => {
    expect(manifest).toContain(`<uses-permission android:name="android.permission.${name}" />`);
  });
});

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

  it("LIV-10 keeps photos and queued codes off cloud backup and device transfer", () => {
    expect(manifest).toContain('android:allowBackup="false"');
    expect(manifest).toContain('android:dataExtractionRules="@xml/data_extraction_rules"');
    const rules = readFileSync(
      path.resolve(
        import.meta.dirname,
        "../../android/app/src/main/res/xml/data_extraction_rules.xml",
      ),
      "utf8",
    );
    for (const section of ["cloud-backup", "device-transfer"]) {
      const body = rules.split(`<${section}>`)[1]?.split(`</${section}>`)[0] ?? "";
      for (const domain of ["root", "file", "database", "sharedpref", "external"])
        expect(body).toContain(`<exclude domain="${domain}" path="." />`);
      expect(body).not.toContain("<include");
    }
  });
});

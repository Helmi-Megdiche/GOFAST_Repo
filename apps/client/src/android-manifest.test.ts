import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const app = path.resolve(import.meta.dirname, "../android/app");
const read = (file: string) => readFileSync(path.join(app, file), "utf8");
const manifest = read("src/main/AndroidManifest.xml");

describe("APP-01 Android manifest", () => {
  it("APP-01 asks for the network and nothing else", () => {
    expect(
      [...manifest.matchAll(/<uses-permission android:name="([^"]+)"/g)].map((m) => m[1]),
    ).toEqual(["android.permission.INTERNET", "android.permission.ACCESS_NETWORK_STATE"]);
  });

  it("APP-01 exports the launcher only: no service, provider, receiver or deep link", () => {
    expect(manifest.match(/android:exported="true"/g)).toHaveLength(1);
    expect(manifest).not.toMatch(/<(service|provider|receiver)\b/);
    expect(manifest.match(/<intent-filter/g)).toHaveLength(1);
    expect(manifest).toContain("android.intent.category.LAUNCHER");
    expect(manifest).not.toContain("<data ");
  });

  it("APP-01 nothing is backed up or moved to another phone", () => {
    expect(manifest).toContain('android:allowBackup="false"');
    expect(manifest).toContain('android:dataExtractionRules="@xml/data_extraction_rules"');
    const rules = read("src/main/res/xml/data_extraction_rules.xml");
    for (const section of ["cloud-backup", "device-transfer"]) {
      const body = rules.split(`<${section}>`)[1]?.split(`</${section}>`)[0] ?? "";
      for (const domain of ["root", "file", "database", "sharedpref", "external"])
        expect(body).toContain(`<exclude domain="${domain}" path="." />`);
      expect(body).not.toContain("<include");
    }
  });

  it("APP-01 no cleartext, except localhost in a debug build", () => {
    expect(manifest).toContain('android:usesCleartextTraffic="false"');
    const main = path.join(app, "src/main");
    for (const file of readdirSync(main, { recursive: true, encoding: "utf8" }))
      if (file.endsWith(".xml") && !file.startsWith("assets"))
        expect(read(`src/main/${file}`)).not.toMatch(
          /(usesCleartextTraffic|cleartextTrafficPermitted)\s*=\s*"true"/,
        );
    const config = read("src/debug/res/xml/network_security_config.xml");
    expect(config).toContain('<base-config cleartextTrafficPermitted="false" />');
    expect(config.match(/<domain[ >][^<]*<\/domain>/g)).toEqual([
      '<domain includeSubdomains="false">localhost</domain>',
    ]);
  });

  it("APP-01 signs DEV builds with its own debug key and leaves WebView debugging to the build type", () => {
    expect(read("build.gradle")).toContain("storeFile file('gofast-dev-debug.keystore')");
    expect(read("build.gradle")).toContain('applicationId "tn.gofast.client"');
    expect(read("src/main/java/tn/gofast/client/MainActivity.java")).not.toContain(
      "setWebContentsDebuggingEnabled",
    );
  });
});

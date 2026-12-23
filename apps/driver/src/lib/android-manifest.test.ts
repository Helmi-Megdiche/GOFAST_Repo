import { readdirSync, readFileSync } from "node:fs";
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

describe("T13 LIV-02 Android manifest: the duty position service", () => {
  it.each(["FOREGROUND_SERVICE", "FOREGROUND_SERVICE_LOCATION", "POST_NOTIFICATIONS", "WAKE_LOCK"])(
    "T13 LIV-02 asks for %s",
    (name) => {
      expect(manifest).toContain(`<uses-permission android:name="android.permission.${name}" />`);
    },
  );

  it("T13 declares the service: location type, not exported", () => {
    const service = /<service[^>]*\/>/.exec(manifest)?.[0] ?? "";
    expect(service).toContain('android:name=".DutyPositionService"');
    expect(service).toContain('android:exported="false"');
    expect(service).toContain('android:foregroundServiceType="location"');
  });

  it.each(["ACCESS_BACKGROUND_LOCATION", "REQUEST_IGNORE_BATTERY_OPTIMIZATIONS"])(
    "T13 does not ask for %s",
    (name) => {
      expect(manifest).not.toContain(`android.permission.${name}"`);
    },
  );
});

describe("T13 LIV-02 the plugins are registered", () => {
  it.each(["DutyPositionPlugin", "PhonePermissionsPlugin"])(
    "T13 %s before super.onCreate",
    (name) => {
      const activity = readFileSync(
        path.resolve(
          import.meta.dirname,
          "../../android/app/src/main/java/tn/gofast/driver/MainActivity.java",
        ),
        "utf8",
      );
      const at = activity.indexOf(`registerPlugin(${name}.class)`);
      expect(at).toBeGreaterThan(-1);
      expect(at).toBeLessThan(activity.indexOf("super.onCreate(savedInstanceState)"));
    },
  );
});

describe("LIV-01 A1b Android: the session token stays on the phone, nothing goes in cleartext", () => {
  const app = path.resolve(import.meta.dirname, "../../android/app/src");
  const read = (file: string) => readFileSync(path.join(app, file), "utf8");

  it("LIV-01 A1b allowBackup is false and the preferences are not backed up or transferred", () => {
    expect(read("main/AndroidManifest.xml")).toContain('android:allowBackup="false"');
    const rules = read("main/res/xml/data_extraction_rules.xml");
    for (const section of ["cloud-backup", "device-transfer"]) {
      const body = rules.split(`<${section}>`)[1]?.split(`</${section}>`)[0] ?? "";
      expect(body).toContain('<exclude domain="sharedpref" path="." />');
    }
  });

  it("LIV-01 A1b no file of the main source set permits cleartext", () => {
    const main = path.join(app, "main");
    const files = readdirSync(main, { recursive: true, encoding: "utf8" }).filter(
      (file) => file.endsWith(".xml") && !file.startsWith("assets"),
    );
    expect(files.length).toBeGreaterThan(3);
    for (const file of files)
      expect(read(`main/${file}`)).not.toMatch(
        /(usesCleartextTraffic|cleartextTrafficPermitted)\s*=\s*"true"/,
      );
    expect(read("main/AndroidManifest.xml")).toContain('android:usesCleartextTraffic="false"');
  });

  it("LIV-01 A1b the debug build permits cleartext for localhost only (adb reverse)", () => {
    expect(read("debug/AndroidManifest.xml")).toContain(
      'android:networkSecurityConfig="@xml/network_security_config"',
    );
    const config = read("debug/res/xml/network_security_config.xml");
    expect(config).toContain('<base-config cleartextTrafficPermitted="false" />');
    expect(config.match(/cleartextTrafficPermitted="true"/g)).toHaveLength(1);
    expect(config.match(/<domain[ >][^<]*<\/domain>/g)).toEqual([
      '<domain includeSubdomains="false">localhost</domain>',
    ]);
  });
});

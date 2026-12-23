import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { nativeApiOrigin } from "./origin";

describe("LIV-01 A1b API origin of the native app", () => {
  it.each(["https://api.gofast.test", "https://api.gofast.test:8443"])(
    "LIV-01 A1b accepts %s",
    (raw) => {
      expect(nativeApiOrigin(raw, false)).toBe(raw);
    },
  );

  it.each(["http://localhost", "http://localhost:4000"])(
    "LIV-01 A1b accepts %s in a dev build only",
    (raw) => {
      expect(nativeApiOrigin(raw, true)).toBe(raw);
      expect(nativeApiOrigin(raw, false)).toBeNull();
    },
  );

  it.each([
    undefined,
    "",
    "api.gofast.test",
    "/v1",
    "http://api.gofast.test",
    "http://127.0.0.1:4000",
    "http://localhost.evil.test",
    "https://api.gofast.test/",
    "https://api.gofast.test/v1",
    "https://api.gofast.test?a=1",
    "https://user:pw@api.gofast.test",
    "ws://api.gofast.test",
    " https://api.gofast.test",
  ])("LIV-01 A1b refuses %j", (raw) => {
    expect(nativeApiOrigin(raw, true)).toBeNull();
  });

  it.each(["", "http://api.gofast.test"])(
    "LIV-01 A1b android:apiapk stops with a clear message for %j",
    (raw) => {
      const script = path.resolve(import.meta.dirname, "../../../../scripts/build-android-api.mjs");
      const run = spawnSync(process.execPath, [script], {
        env: { ...process.env, VITE_FG_API_ORIGIN: raw },
        encoding: "utf8",
      });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("VITE_FG_API_ORIGIN");
    },
  );
});

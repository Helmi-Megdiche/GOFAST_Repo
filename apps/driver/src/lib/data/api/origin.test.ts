import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("LIV-01 A1b API origin of the native app", () => {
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

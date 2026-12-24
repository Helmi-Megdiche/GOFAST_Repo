import { describe, expect, it } from "vitest";
import { EXAMPLE_WEBHOOK_SECRET_KEY, loadConfig } from "../../config.ts";

describe("PRO-07 WEBHOOK_SECRET_KEY", () => {
  const key = Buffer.alloc(32, 9).toString("base64");

  it("PRO-07: optional; unset or empty is off, 32 bytes in base64 is the key", () => {
    expect(loadConfig({}).webhookSecretKey).toBeUndefined();
    expect(loadConfig({ WEBHOOK_SECRET_KEY: "" }).webhookSecretKey).toBeUndefined();
    expect(loadConfig({ WEBHOOK_SECRET_KEY: key }).webhookSecretKey).toEqual(Buffer.alloc(32, 9));
  });

  it.each([Buffer.alloc(31).toString("base64"), "not a key", `${key}x=`])(
    "PRO-07: a malformed one stops the start, naming the variable and never the value",
    (value) => {
      const load = () => loadConfig({ WEBHOOK_SECRET_KEY: value });
      expect(load).toThrow(/WEBHOOK_SECRET_KEY must be 32 bytes in base64/);
      expect(load).not.toThrow(new RegExp(value.replace(/[+]/g, "\\+")));
    },
  );

  it("PRO-07: production refuses the public example key", () => {
    expect(() =>
      loadConfig({
        NODE_ENV: "production",
        TOTP_KEY: key,
        WEBHOOK_SECRET_KEY: EXAMPLE_WEBHOOK_SECRET_KEY,
      }),
    ).toThrow(/WEBHOOK_SECRET_KEY is the example key/);
  });
});

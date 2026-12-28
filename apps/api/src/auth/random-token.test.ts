import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { newSessionId } from "./crypto.ts";
import { randomToken } from "./random-token.ts";

describe("#697 LIV-01 T58: a random token never looks like an attack to the firewall", () => {
  it("draws again while the token holds two hyphens in a row", () => {
    const draws = ["8-Wjp--ofZ0T", "61--6-f7NH6A", "9-gAks1V-A8p"];
    const token = randomToken(9, (size) => {
      expect(size).toBe(9);
      return Buffer.from(draws.shift()!, "base64url");
    });
    expect(token).toBe("9-gAks1V-A8p");
    expect(draws).toEqual([]);
  });

  it("keeps the length and the alphabet of the contract", () => {
    expect(newSessionId()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomToken(16)).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });

  it("is the only way the API makes a base64url secret", () => {
    const src = join(import.meta.dirname, "..");
    const direct = readdirSync(src, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
      .filter((file) =>
        /randomBytes\([^)]*\)\s*\.toString\("base64url"\)/.test(
          readFileSync(join(src, file), "utf8"),
        ),
      );
    expect(direct).toEqual([]);
  });
});

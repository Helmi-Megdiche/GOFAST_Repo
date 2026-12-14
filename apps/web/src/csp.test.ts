import { describe, expect, it } from "vitest";
import { buildCsp } from "./csp";

describe("CSP (GH-162, ESP-09)", () => {
  it("without a Google client id no Google host is allowed", () => {
    for (const googleClientId of [undefined, "", "  "]) {
      expect(buildCsp({ production: true, googleClientId })).not.toContain("google");
    }
  });
  it("with a client id only the four GIS sources are added, and nothing else changes", () => {
    const before = buildCsp({ production: true }).split("; ");
    const after = buildCsp({
      production: true,
      googleClientId: "id.apps.googleusercontent.com",
    }).split("; ");
    const added = after.filter((d) => !before.includes(d));
    expect(added).toEqual([
      "script-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/client",
      "style-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/style",
      "connect-src 'self' https://accounts.google.com/gsi/",
      "frame-src https://accounts.google.com/gsi/",
    ]);
    expect(before.filter((d) => !after.includes(d))).toHaveLength(3);
    expect(after).toContain("default-src 'self'");
    expect(after).toContain("frame-ancestors 'none'");
  });
});

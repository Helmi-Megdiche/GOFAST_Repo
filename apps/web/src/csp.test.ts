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
  it("PRO-08: the page inside the Shopify admin lets App Bridge in and that admin frame it", () => {
    const site = buildCsp({ production: true }).split("; ");
    const page = buildCsp({
      production: true,
      shopify: { shop: "demo.myshopify.com" },
    }).split("; ");
    expect(page.filter((d) => !site.includes(d))).toEqual([
      "script-src 'self' 'unsafe-inline' https://cdn.shopify.com",
      "connect-src 'self' https://cdn.shopify.com",
      "frame-ancestors https://demo.myshopify.com https://admin.shopify.com",
    ]);
    expect(site.filter((d) => !page.includes(d))).toHaveLength(3);
    expect(buildCsp({ production: true, shopify: { shop: null } })).toContain(
      "frame-ancestors 'none'",
    );
  });
});

import { describe, expect, it } from "vitest";
import { buildHomeJsonLd, serializeJsonLd } from "./json-ld";

const SITE = "https://fastgo.example";

describe("FE-08 JSON-LD", () => {
  it("has an Organization and a WebSite with the language of the page", () => {
    const doc = buildHomeJsonLd({ siteUrl: `${SITE}/`, locale: "ar" });
    const org = doc["@graph"].find((n) => n["@type"] === "Organization")!;
    const site = doc["@graph"].find((n) => n["@type"] === "WebSite")!;
    expect(doc["@context"]).toBe("https://schema.org");
    expect(org).toMatchObject({ name: "GOFAST", url: SITE, logo: `${SITE}/brand/logo-light.png` });
    expect(site).toMatchObject({ name: "GOFAST", url: `${SITE}/ar`, inLanguage: "ar" });
  });

  it("FE-08 carries no address, phone, tax id, hours or price", () => {
    const text = JSON.stringify(buildHomeJsonLd({ siteUrl: SITE, locale: "fr" }));
    for (const key of [
      "address",
      "telephone",
      "taxID",
      "vatID",
      "openingHours",
      "priceRange",
      "price",
    ]) {
      expect(text).not.toContain(`"${key}"`);
    }
  });

  it("escapes < so the block cannot close its script tag", () => {
    expect(serializeJsonLd({ a: "</script><b>" })).not.toContain("<");
    expect(JSON.parse(serializeJsonLd({ a: "</script>" }))).toEqual({ a: "</script>" });
  });
});

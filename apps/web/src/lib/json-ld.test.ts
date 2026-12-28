import { describe, expect, it } from "vitest";
import { buildCityJsonLd, buildHomeJsonLd, buildOfferJsonLd, serializeJsonLd } from "./json-ld";

const SITE = "https://fastgo.example";

describe("FE-08 JSON-LD", () => {
  it("has an Organization and a WebSite with the language of the page", () => {
    const doc = buildHomeJsonLd({ siteUrl: `${SITE}/`, locale: "ar" });
    const org = doc["@graph"].find((n) => n["@type"] === "Organization")!;
    const site = doc["@graph"].find((n) => n["@type"] === "WebSite")!;
    expect(doc["@context"]).toBe("https://schema.org");
    expect(org).toMatchObject({
      name: "Apex Express Delivery",
      url: SITE,
      logo: `${SITE}/brand/logo-light.svg`,
    });
    expect(site).toMatchObject({
      name: "Apex Express Delivery",
      url: `${SITE}/ar`,
      inLanguage: "ar",
    });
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

const CITIES = ["Tunis", "Ariana", "Ben Arous", "La Manouba"];

describe("FE-08 city and offer JSON-LD", () => {
  it("city page: a Service for the city and its breadcrumb, in the page language", () => {
    const doc = buildCityJsonLd({
      siteUrl: `${SITE}/`,
      locale: "ar",
      path: "/zones/tunis",
      name: "Livraison à Tunis",
      city: "Tunis",
      crumbs: [
        { name: "Accueil", path: "" },
        { name: "Zones", path: "/zones" },
        { name: "Tunis", path: "/zones/tunis" },
      ],
    });
    const [service, crumbs] = doc["@graph"];
    expect(doc["@context"]).toBe("https://schema.org");
    expect(service).toMatchObject({
      "@type": "Service",
      name: "Livraison à Tunis",
      url: `${SITE}/ar/zones/tunis`,
      inLanguage: "ar",
      provider: { "@type": "Organization", name: "Apex Express Delivery", url: SITE },
      areaServed: { "@type": "City", name: "Tunis" },
    });
    expect(crumbs).toMatchObject({ "@type": "BreadcrumbList" });
    expect(crumbs!.itemListElement).toEqual([
      { "@type": "ListItem", position: 1, name: "Accueil", item: `${SITE}/ar` },
      { "@type": "ListItem", position: 2, name: "Zones", item: `${SITE}/ar/zones` },
      { "@type": "ListItem", position: 3, name: "Tunis", item: `${SITE}/ar/zones/tunis` },
    ]);
  });

  it("offer page: a Service serving the four cities and its breadcrumb", () => {
    const doc = buildOfferJsonLd({
      siteUrl: SITE,
      locale: "fr",
      path: "/services/express",
      name: "Express",
      description: "Pour ce qui ne peut pas attendre.",
      cities: CITIES,
      crumbs: [
        { name: "Accueil", path: "" },
        { name: "Services", path: "/services" },
        { name: "Express", path: "/services/express" },
      ],
    });
    expect(doc["@graph"][0]).toMatchObject({
      "@type": "Service",
      name: "Express",
      description: "Pour ce qui ne peut pas attendre.",
      inLanguage: "fr",
      provider: { "@type": "Organization", name: "Apex Express Delivery", url: SITE },
      areaServed: CITIES.map((name) => ({ "@type": "City", name })),
    });
    expect(doc["@graph"][1]!["@type"]).toBe("BreadcrumbList");
  });

  it("FE-08 carries no address, phone, hours or price", () => {
    const text = JSON.stringify([
      buildCityJsonLd({
        siteUrl: SITE,
        locale: "fr",
        path: "/zones/tunis",
        name: "x",
        city: "Tunis",
        crumbs: [],
      }),
      buildOfferJsonLd({
        siteUrl: SITE,
        locale: "fr",
        path: "/services/express",
        name: "x",
        description: "y",
        cities: CITIES,
        crumbs: [],
      }),
    ]);
    for (const key of ["address", "telephone", "openingHours", "priceRange", "price", "offers"]) {
      expect(text).not.toContain(`"${key}"`);
    }
  });
});

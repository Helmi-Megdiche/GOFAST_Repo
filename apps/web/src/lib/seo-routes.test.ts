import { describe, expect, it } from "vitest";
import { locales } from "@fastgo/i18n";
import {
  CITY_PAGES,
  INDEXABLE_PATHS,
  LEGAL_DOCS,
  OFFER_PAGES,
  PRIVATE_PREFIXES,
  buildSitemapEntries,
  buildRobotsRules,
  indexingEnabled,
} from "./seo-routes";

const SITE = "https://fastgo.example";

describe("FE-08 route list", () => {
  it("lists the public pages and the four legal documents", () => {
    expect(INDEXABLE_PATHS).toEqual(
      expect.arrayContaining([
        "",
        "/services",
        "/zones",
        "/commercants",
        "/suivi",
        "/aide",
        "/contact",
        "/livreur",
        "/installer",
        "/fermer-mon-compte",
      ]),
    );
    expect(LEGAL_DOCS.map((d) => d.slug)).toEqual([
      "cgv",
      "confidentialite",
      "mentions-legales",
      "cookies",
    ]);
  });

  it("FE-08 never lists a private path", () => {
    const urls = buildSitemapEntries(SITE).map((e) => e.url);
    // Robots disallows by prefix of the path after the language: so does this check.
    const paths = urls.map((u) => new URL(u).pathname.replace(/^\/(fr|ar|en)/, ""));
    for (const prefix of PRIVATE_PREFIXES) {
      expect(paths.some((p) => p.startsWith(prefix))).toBe(false);
    }
    expect(urls.some((u) => u.endsWith("/legal"))).toBe(false);
  });

  it("FE-08 gives each page a url per locale with hreflang and x-default = fr", () => {
    const entries = buildSitemapEntries(SITE);
    const count =
      INDEXABLE_PATHS.length + LEGAL_DOCS.length + CITY_PAGES.length + OFFER_PAGES.length;
    expect(entries).toHaveLength(count * locales.length);
    const ar = entries.find((e) => e.url === `${SITE}/ar/services`)!;
    expect(ar.alternates?.languages).toEqual({
      fr: `${SITE}/fr/services`,
      ar: `${SITE}/ar/services`,
      en: `${SITE}/en/services`,
      "x-default": `${SITE}/fr/services`,
    });
    expect(entries.some((e) => e.url === `${SITE}/fr`)).toBe(true);
    expect(entries.some((e) => e.url === `${SITE}/en/legal/cookies`)).toBe(true);
  });

  it("FE-08 lists the city and offer landing pages in every locale", () => {
    expect(CITY_PAGES.map((c) => c.slug)).toEqual(["tunis", "ariana", "ben-arous", "manouba"]);
    expect(CITY_PAGES.map((c) => c.key)).toEqual(["tunis", "ariana", "benArous", "manouba"]);
    expect(OFFER_PAGES.map((o) => [o.slug, o.code])).toEqual([
      ["express", "express"],
      ["standard", "standard"],
      ["programmee", "scheduled"],
    ]);
    const entries = buildSitemapEntries(SITE);
    const ar = entries.find((e) => e.url === `${SITE}/ar/zones/ben-arous`)!;
    expect(ar.alternates?.languages).toEqual({
      fr: `${SITE}/fr/zones/ben-arous`,
      ar: `${SITE}/ar/zones/ben-arous`,
      en: `${SITE}/en/zones/ben-arous`,
      "x-default": `${SITE}/fr/zones/ben-arous`,
    });
    expect(entries.some((e) => e.url === `${SITE}/en/services/programmee`)).toBe(true);
  });

  it("FE-08 strips a trailing slash of the site url", () => {
    expect(buildSitemapEntries(`${SITE}/`)[0]!.url.startsWith(`${SITE}/fr`)).toBe(true);
  });
});

describe("FE-08 robots", () => {
  it("indexing on: allows / and disallows the private prefixes in every locale", () => {
    const robots = buildRobotsRules({ siteUrl: SITE, indexing: true });
    expect(robots.rules).toEqual([
      {
        userAgent: "*",
        allow: "/",
        disallow: locales.flatMap((l) => PRIVATE_PREFIXES.map((p) => `/${l}${p}`)),
      },
    ]);
    expect(robots.sitemap).toBe(`${SITE}/sitemap.xml`);
  });

  it("indexing off: disallows everything and lists no sitemap", () => {
    const robots = buildRobotsRules({ siteUrl: SITE, indexing: false });
    expect(robots.rules).toEqual([{ userAgent: "*", disallow: "/" }]);
    expect(robots.sitemap).toBeUndefined();
  });

  it("indexingEnabled needs the flag and a real public url", () => {
    expect(indexingEnabled({ flag: "on", siteUrl: SITE })).toBe(true);
    expect(indexingEnabled({ flag: undefined, siteUrl: SITE })).toBe(false);
    expect(indexingEnabled({ flag: "off", siteUrl: SITE })).toBe(false);
    expect(indexingEnabled({ flag: "on", siteUrl: undefined })).toBe(false);
    expect(indexingEnabled({ flag: "on", siteUrl: "" })).toBe(false);
    expect(indexingEnabled({ flag: "on", siteUrl: "http://localhost:3000" })).toBe(false);
    expect(indexingEnabled({ flag: "on", siteUrl: "https://staging.invalid" })).toBe(false);
    expect(indexingEnabled({ flag: "on", siteUrl: "not a url" })).toBe(false);
  });
});

import { describe, expect, it } from "vitest";
import { locales, messages } from "@fastgo/i18n";
import { PWA_BACKGROUND_COLOR, PWA_THEME_COLOR } from "@fastgo/ui";
import { buildManifest, manifestStrings } from "./manifest";

describe.each(locales)("FE-13 manifest (%s)", (locale) => {
  const manifest = buildManifest(locale, manifestStrings(locale));

  it("carries the language and its direction", () => {
    expect(manifest.lang).toBe(locale);
    expect(manifest.dir).toBe(locale === "ar" ? "rtl" : "ltr");
  });

  it("is identified by its own scope, and starts inside it", () => {
    expect(manifest.id).toBe(`/${locale}/`);
    expect(manifest.scope).toBe(`/${locale}/`);
    expect(manifest.start_url).toBe(`/${locale}/compte`);
    expect(manifest.start_url.startsWith(manifest.scope)).toBe(true);
    expect(manifest.display).toBe("standalone");
  });

  it("takes names and description from the catalog, never empty", () => {
    const catalog = messages[locale].pwa;
    expect(manifest.name).toBe(catalog.name);
    expect(manifest.short_name).toBe(catalog.shortName);
    expect(manifest.description).toBe(messages[locale].meta.description);
    for (const text of [manifest.name, manifest.short_name, manifest.description]) {
      expect(text.trim()).not.toBe("");
    }
  });

  it("brand name is the product's, the short one under the icon", () => {
    expect(manifest.name).toBe("Apex Express Delivery");
    expect(manifest.short_name).toBe("Apex Express");
  });

  it("uses the shared colors", () => {
    expect(manifest.theme_color).toBe(PWA_THEME_COLOR);
    expect(manifest.background_color).toBe(PWA_BACKGROUND_COLOR);
  });

  it("lists 192 and 512 (any) and a maskable 512, all under /brand/", () => {
    expect(manifest.icons).toEqual([
      { src: "/brand/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/brand/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      {
        src: "/brand/icon-maskable-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ]);
    for (const icon of manifest.icons) expect(icon.src.startsWith("/brand/")).toBe(true);
  });
});

describe("FE-13 manifest: values come from the arguments", () => {
  it("dir follows the locale, strings are the ones passed in", () => {
    const strings = { name: "N", shortName: "S", description: "D" };
    expect(buildManifest("ar", strings)).toMatchObject({ dir: "rtl", name: "N", short_name: "S" });
    expect(buildManifest("en", strings)).toMatchObject({ dir: "ltr", description: "D" });
  });
});

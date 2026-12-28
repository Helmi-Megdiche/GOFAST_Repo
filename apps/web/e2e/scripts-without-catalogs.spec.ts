import { expect, test } from "./texts";

// The texts reach a page with its own data. A script that carries the catalogs (all languages, about 380 KB compressed)
// means that a build could no longer drop `@fastgo/i18n/fr|ar|en` from a page that only formats a date.
for (const path of ["/fr", "/ar/connexion", "/en/suivi"]) {
  test(`N1: the scripts of ${path} hold no catalog`, async ({ page }) => {
    const scripts: Promise<{ url: string; body: string }>[] = [];
    page.on("response", (response) => {
      if (response.request().resourceType() !== "script" || !response.ok()) return;
      scripts.push(response.text().then((body) => ({ url: response.url(), body })));
    });
    await page.goto(path, { waitUntil: "networkidle" });
    const loaded = await Promise.all(scripts);
    expect(loaded.length).toBeGreaterThan(3);
    // The marks of the product's name exist only in the raw catalogs.
    expect(
      loaded.filter(({ body }) => /__BRAND(_[A-Z]+)?__/.test(body)).map(({ url }) => url),
    ).toEqual([]);
  });
}

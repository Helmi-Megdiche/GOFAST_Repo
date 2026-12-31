import { expect, test } from "./texts";

/** FE-08: sitemap, robots.txt and structured data of the public site. */

const PRIVATE = [
  "/commander",
  "/compte",
  "/d/",
  "/code",
  "/mot-de-passe",
  "/connexion",
  "/inscription",
  "/rejoindre",
  "/google-telephone",
  "/dev",
  "/pro",
];

test("FE-08 /sitemap.xml is XML with fr, ar and en urls and no private path", async ({
  request,
}) => {
  const res = await request.get("/sitemap.xml");
  expect(res.status()).toBe(200);
  expect(res.headers()["content-type"]).toContain("xml");
  const body = await res.text();
  const locs = [...body.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]!).pathname);
  for (const lang of ["fr", "ar", "en"]) {
    expect(locs).toContain(`/${lang}`);
    expect(locs).toContain(`/${lang}/services`);
    expect(locs).toContain(`/${lang}/legal/cgv`);
  }
  expect(body).toContain('hreflang="x-default"');
  // Robots disallows by prefix of the path after the language: so does this check.
  const paths = locs.map((p) => p.replace(/^\/(fr|ar|en)/, ""));
  for (const prefix of PRIVATE) expect(paths.some((p) => p.startsWith(prefix))).toBe(false);
  for (const lang of ["fr", "ar", "en"]) {
    expect(locs).toContain(`/${lang}/zones/tunis`);
    expect(locs).toContain(`/${lang}/services/programmee`);
  }
});

test("FE-08 /robots.txt blocks everything when indexing is not switched on (staging)", async ({
  request,
}) => {
  const res = await request.get("/robots.txt");
  expect(res.status()).toBe(200);
  const body = await res.text();
  expect(body).toContain("User-Agent: *");
  expect(body).toMatch(/Disallow: \/\s*$/m);
  expect(body).not.toContain("Sitemap:");
});

test("FE-08 the locale proxy does not redirect /sitemap.xml or /robots.txt", async ({
  request,
}) => {
  for (const path of ["/sitemap.xml", "/robots.txt"]) {
    const res = await request.get(path, { maxRedirects: 0 });
    expect(res.status()).toBe(200);
  }
});

for (const locale of ["fr", "ar"]) {
  test(`FE-08 home has one valid JSON-LD block in ${locale}`, async ({ page }) => {
    await page.goto(`/${locale}`);
    const blocks = await page.locator('script[type="application/ld+json"]').allTextContents();
    expect(blocks).toHaveLength(1);
    const data = JSON.parse(blocks[0]!);
    const types = data["@graph"].map((node: { "@type": string }) => node["@type"]);
    expect(types).toEqual(["Organization", "WebSite"]);
    const site = data["@graph"][1];
    expect(site.inLanguage).toBe(locale);
    expect(data["@graph"][0].logo).toMatch(/^https?:\/\/.+\/brand\/logo-light\.svg$/);
  });
}

for (const locale of ["fr", "ar"]) {
  test(`FE-08 city page has one valid Service and breadcrumb JSON-LD in ${locale}`, async ({
    page,
  }) => {
    await page.goto(`/${locale}/zones/ben-arous`);
    const blocks = await page.locator('script[type="application/ld+json"]').allTextContents();
    expect(blocks).toHaveLength(1);
    const [service, crumbs] = JSON.parse(blocks[0]!)["@graph"];
    expect(service["@type"]).toBe("Service");
    expect(service.inLanguage).toBe(locale);
    expect(service.areaServed).toEqual({ "@type": "City", name: expect.any(String) });
    expect(service.url).toMatch(new RegExp(`/${locale}/zones/ben-arous$`));
    expect(crumbs["@type"]).toBe("BreadcrumbList");
    expect(crumbs.itemListElement).toHaveLength(3);
    await expect(page.locator("h1")).toBeVisible();
    await expect(page).toHaveTitle(/Apex Delivery/);
  });

  test(`FE-08 offer page has one valid Service and breadcrumb JSON-LD in ${locale}`, async ({
    page,
  }) => {
    await page.goto(`/${locale}/services/programmee`);
    const blocks = await page.locator('script[type="application/ld+json"]').allTextContents();
    expect(blocks).toHaveLength(1);
    const [service, crumbs] = JSON.parse(blocks[0]!)["@graph"];
    expect(service["@type"]).toBe("Service");
    expect(service.inLanguage).toBe(locale);
    expect(service.areaServed).toHaveLength(4);
    expect(JSON.stringify(service)).not.toContain('"price');
    expect(crumbs.itemListElement).toHaveLength(3);
    await expect(page.locator("h1")).toBeVisible();
  });
}

test("FE-08 an unknown city or offer slug is a 404", async ({ request }) => {
  for (const path of ["/fr/zones/sfax", "/fr/services/premium", "/ar/zones/sfax"]) {
    expect((await request.get(path)).status()).toBe(404);
  }
});

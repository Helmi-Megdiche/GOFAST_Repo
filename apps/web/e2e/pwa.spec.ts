import type { Page } from "@playwright/test";
import { LOCALES, VIEWPORTS, checkPage, noOverflow, openForm } from "./helpers";
import { expect, test } from "./texts";

/**
 * FE-13 / T02 (GH-37): the installable web app. Manifest per language, head tags, the /installer page
 * and the C01 banner. T02 itself (order from an installed iPhone) stays Blocked: it needs a real phone.
 * Default Playwright config only: nothing here needs the faked API.
 */

const ALL_LOCALES = [
  { code: "fr", dir: "ltr" },
  { code: "ar", dir: "rtl" },
  { code: "en", dir: "ltr" },
] as const;

const PASSWORD = "fastgo-demo-2026"; // fixture password, mock only
const CUSTOMER = "+216 98 000 001"; // fixture account Sami T.

type Manifest = {
  id: string;
  scope: string;
  start_url: string;
  lang: string;
  dir: string;
  display: string;
  name: string;
  short_name: string;
  description: string;
  theme_color: string;
  background_color: string;
  icons: { src: string; sizes: string; type: string; purpose: string }[];
};

async function signIn(page: Page) {
  await openForm(page, "/fr/connexion");
  await page.getByRole("textbox", { name: "Téléphone ou e-mail" }).fill(CUSTOMER);
  await page.locator('input[name="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "Se connecter" }).click();
  await expect(page).not.toHaveURL(/\/connexion/);
}

/** C01 is loaded when its in-progress section exists: it only renders after the dashboard was read. */
async function openAccountHome(page: Page) {
  await page.goto("/fr/compte");
  await expect(page.locator('[data-slot="inProgress"]')).toBeVisible();
}

for (const locale of ALL_LOCALES) {
  test(`FE-13 T02: /${locale.code}/manifest.webmanifest is valid and its icons are real PNGs`, async ({
    request,
  }) => {
    const response = await request.get(`/${locale.code}/manifest.webmanifest`);
    expect(response.status()).toBe(200);
    expect(response.headers()["content-type"]).toContain("application/manifest+json");
    const manifest = (await response.json()) as Manifest;

    expect(manifest).toMatchObject({
      id: `/${locale.code}/`,
      scope: `/${locale.code}/`,
      start_url: `/${locale.code}/compte`,
      lang: locale.code,
      dir: locale.dir,
      display: "standalone",
      name: "Apex Delivery",
      short_name: "Apex Delivery",
    });
    expect(manifest.description.trim()).not.toBe("");
    expect(manifest.theme_color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(manifest.background_color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(manifest.icons.map((icon) => `${icon.sizes} ${icon.purpose}`)).toEqual([
      "192x192 any",
      "512x512 any",
      "512x512 maskable",
    ]);

    for (const icon of manifest.icons) {
      const png = await request.get(icon.src);
      expect(png.status(), icon.src).toBe(200);
      expect(png.headers()["content-type"], icon.src).toContain("image/png");
      const bytes = await png.body();
      // PNG signature, then the IHDR chunk: width and height are big-endian at bytes 16 and 20.
      expect(bytes.subarray(1, 4).toString("ascii"), icon.src).toBe("PNG");
      const declared = Number(icon.sizes.split("x")[0]);
      expect(bytes.readUInt32BE(16), `${icon.src} width`).toBe(declared);
      expect(bytes.readUInt32BE(20), `${icon.src} height`).toBe(declared);
    }
  });
}

test("FE-13 T02: a manifest without a language or with an unknown one is a 404", async ({
  request,
}) => {
  for (const url of ["/manifest.webmanifest", "/xx/manifest.webmanifest"]) {
    const response = await request.get(url);
    expect(response.status(), url).toBe(404);
  }
});

for (const locale of ALL_LOCALES) {
  for (const url of [`/${locale.code}`, `/${locale.code}/installer`]) {
    test(`FE-13 T02: ${url} head links its own manifest, the apple-touch-icon and the theme color`, async ({
      page,
      request,
    }) => {
      await page.goto(url, { waitUntil: "domcontentloaded" });
      await expect(page.locator('link[rel="manifest"]')).toHaveCount(1);
      await expect(page.locator('link[rel="manifest"]')).toHaveAttribute(
        "href",
        `/${locale.code}/manifest.webmanifest`,
      );
      await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveAttribute(
        "href",
        /^\/brand\/apple-touch-icon\.png/,
      );
      await expect(page.locator('meta[name="apple-mobile-web-app-title"]')).toHaveAttribute(
        "content",
        "Apex Delivery",
      );

      // The theme color of the page is the one of the manifest.
      const manifest = (await (
        await request.get(`/${locale.code}/manifest.webmanifest`)
      ).json()) as Manifest;
      await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute(
        "content",
        manifest.theme_color,
      );
    });
  }
}

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`FE-13 T02: /${locale.code}/installer at ${viewport.width}px`, async ({ page }) => {
      await page.setViewportSize(viewport);
      const response = await page.goto(`/${locale.code}/installer`);
      expect(response?.status()).toBe(200);
      await checkPage(page, locale, `IP01-Installer-${locale.code}-${viewport.width}`);

      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      expect(await noOverflow(page), "horizontal overflow in px").toBeLessThanOrEqual(0);
      const lists = page.locator("main ol");
      await expect(lists).toHaveCount(2);
      for (const list of await lists.all()) {
        await expect(list.locator("> li")).toHaveCount(3);
      }
      // Each list sits in its own section, named by an h2.
      await expect(page.locator("main section h2")).toHaveCount(2);

      await page
        .getByRole("link", { name: /Continuer sans installer|المتابعة دون التثبيت/ })
        .click();
      // /compte needs a session: the way back is kept in ?next=.
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/connexion\\?next=%2Fcompte$`));
    });
  }
}

test("FE-13 T02: /fr/installer shows both platforms, the SMS note, and the continue link", async ({
  page,
}) => {
  await page.goto("/fr/installer");
  await expect(page.getByRole("heading", { level: 2, name: "iPhone (Safari)" })).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: "Android (Chrome)" })).toBeVisible();
  await expect(
    page.getByText("Sans notifications, suivez vos commandes depuis votre compte"),
  ).toBeVisible();
  await expect(page.getByRole("link", { name: "Continuer sans installer" })).toHaveAttribute(
    "href",
    "/fr/compte",
  );
  // The working names never reach the page.
  expect(await page.locator("main").innerText()).not.toMatch(/fastgo|gofast/i);
});

test("FE-13 T02: C01 invites to install, and says nothing inside the installed app", async ({
  page,
}) => {
  await signIn(page);

  // In a normal tab the banner shows and points to the install page.
  await openAccountHome(page);
  const banner = page.locator('[data-slot="installBanner"]');
  await expect(banner.getByRole("link", { name: "Voir comment faire" })).toHaveAttribute(
    "href",
    "/fr/installer",
  );

  // Installed on Android or desktop: display-mode is standalone.
  await page.addInitScript(() => {
    const original = window.matchMedia.bind(window);
    window.matchMedia = (query: string) =>
      query === "(display-mode: standalone)"
        ? ({
            matches: true,
            media: query,
            addEventListener: () => {},
            removeEventListener: () => {},
          } as unknown as MediaQueryList)
        : original(query);
  });
  await openAccountHome(page);
  // openAccountHome waited for the loaded dashboard, so the banner had its chance to show.
  await expect(banner).toHaveCount(0);
});

test("FE-13 T02: C01 shows no banner on the iPhone home screen (navigator.standalone)", async ({
  page,
}) => {
  await signIn(page);
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "standalone", { value: true, configurable: true });
  });
  await openAccountHome(page);
  await expect(page.locator('[data-slot="installBanner"]')).toHaveCount(0);
});

import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  LOCALES,
  checkScreen,
  phonePlaceholder,
  knowDevice,
  signIn,
  text,
  fill,
  DRIVER_PIN_LENGTH,
  SAMI,
  noChat,
  wholePage,
} from "./helpers";

// LIV-01, LIV-02 (GH-49 D0): every screen in fr and ar, at the width of the project (360 and 412 px): lang, dir,
// no horizontal scroll, axe. The three signed-in screens are visited by their tabs after one sign-in per test.
for (const locale of LOCALES) {
  const t = text(locale.code);

  test.describe(`LIV-01 screens in ${locale.code}`, () => {
    test("AL01 sign-in on a known device", async ({ page }) => {
      await knowDevice(page, locale.code);
      await page.goto(`/${locale.code}/connexion`);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(
        fill(t.signIn.greeting, { name: SAMI.firstName }),
      );
      await expect(
        page.getByRole("group", {
          name: fill(t.signIn.pinLabel, { length: String(DRIVER_PIN_LENGTH) }),
        }),
      ).toBeVisible();
      await expect(page.getByRole("button")).toHaveCount(12); // 10 digits, erase, confirm (the language entry is a link)
      await checkScreen(page, locale, "al01");
    });

    test("unknown device: the message and the visible phone placeholder", async ({ page }) => {
      await page.goto(`/${locale.code}/connexion`);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.unknownDevice.title);
      await expect(page.getByRole("main")).toContainText(phonePlaceholder(locale.code));
      await expect(page.getByRole("button")).toHaveCount(0); // no keypad: nothing to type on an unknown device
      await checkScreen(page, locale, "unknown-device");
    });

    test("unknown device in a dev build (this e2e build): a link goes to the dev enrolment screen", async ({
      page,
    }) => {
      await page.goto(`/${locale.code}/connexion`);
      await page.getByRole("link", { name: t.dev.title }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/dev$`));
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.dev.title);
    });

    test("AL22 language", async ({ page }) => {
      await page.goto(`/${locale.code}/langue`);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.language.title);
      await expect(page.getByRole("radio")).toHaveCount(3);
      await expect(
        page.getByRole("radio", { name: t.language.options[locale.code] }),
      ).toBeChecked();
      await checkScreen(page, locale, "al22");
    });

    test("T35 AL21 appearance: follows the phone, then keeps the choice", async ({ page }) => {
      const names = {
        fr: ["Automatique", "Sombre"],
        ar: ["تلقائي", "داكن"],
        en: ["Automatic", "Dark"],
      }[locale.code];
      const html = page.locator("html");
      await page.emulateMedia({ colorScheme: "dark" });
      await page.goto(`/${locale.code}/apparence`);
      await expect(html).toHaveAttribute("data-theme", "dark");
      await expect(page.getByRole("radio", { name: names[0] })).toBeChecked();
      await page.emulateMedia({ colorScheme: "light" });
      await expect(html).toHaveAttribute("data-theme", "light");
      await page.getByRole("radio", { name: names[1] }).check();
      await expect(html).toHaveAttribute("data-theme", "dark");
      await page.reload();
      await expect(html).toHaveAttribute("data-theme", "dark");
      await expect(page.getByRole("radio", { name: names[1] })).toBeChecked();
      await checkScreen(page, locale, "al21");
    });

    test("not-found, unknown path and unknown language", async ({ page }) => {
      await page.goto(`/${locale.code}/nimporte-quoi`);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.notFound.title);
      await checkScreen(page, locale, "not-found");
      // an unknown first segment is a not-found, in the last chosen language (none chosen here: fr)
      await page.goto(`/de/profil`);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(text("fr").notFound.title);
    });

    test("AL03 missions, caisse and AL20 profile after one sign-in", async ({ page }) => {
      await signIn(page, locale.code);
      await expect(page.getByRole("heading", { level: 2 })).toHaveText(t.home.offTitle);
      await checkScreen(page, locale, "al03");

      const tabs = page.getByRole("navigation", { name: t.tabs.label });
      await expect(tabs.getByRole("link")).toHaveCount(4);
      await expect(tabs.getByRole("link", { name: t.tabs.missions })).toHaveAttribute(
        "aria-current",
        "page",
      );

      await tabs.getByRole("link", { name: t.tabs.cash }).click();
      await expect(page.getByRole("heading", { level: 2 })).toHaveText(t.cash.emptyTitle);
      await expect(tabs.getByRole("link", { name: t.tabs.cash })).toHaveAttribute(
        "aria-current",
        "page",
      );
      await checkScreen(page, locale, "caisse");

      await tabs.getByRole("link", { name: t.tabs.profile }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.tabs.profile);
      await expect(page.getByRole("heading", { level: 2, name: SAMI.firstName })).toBeVisible();
      // ZC8 made the profile longer than the phone.
      await expect(page.getByRole("list", { name: t.vehicle.listLabel })).toBeVisible();
      await wholePage(page);
      await checkScreen(page, locale, "al20");
    });
  });
}

for (const locale of LOCALES) {
  test(`LIV-02 AL03 on duty in ${locale.code}: axe, lang, dir, no horizontal scroll`, async ({
    page,
  }) => {
    const t = text(locale.code);
    await signIn(page, locale.code);
    await noChat(page);
    await page.getByRole("button", { name: t.home.goOn }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.missions.header);
    await wholePage(page);
    await checkScreen(page, locale, "al03-on-duty");
  });
}

test("LIV-11 four tabs, and no Gains tab before the earnings (XA12)", async ({ page }) => {
  await signIn(page, "fr");
  const t = text("fr").tabs;
  await expect(page.getByRole("navigation", { name: t.label }).getByRole("link")).toHaveText([
    t.missions,
    t.cash,
    t.history,
    t.profile,
  ]);
});

test("GH-49 dev build: the profile (AL20) links to the dev tools, so the test-offer buttons are reachable once signed in", async ({
  page,
}) => {
  await signIn(page, "fr");
  await page
    .getByRole("navigation", { name: text("fr").tabs.label })
    .getByRole("link", { name: text("fr").tabs.profile })
    .click();
  await page.getByRole("link", { name: text("fr").dev.title }).click();
  await expect(page).toHaveURL(/\/fr\/dev$/);
  await expect(page.getByRole("button", { name: text("fr").dev.sendOffer })).toBeVisible();
});

// The Android app draws edge to edge: Capacitor sets --safe-area-inset-* on <html> (the browser's env() is 0 here), and the top of
// every screen and the bottom tab bar must clear the system bars. With no inset nothing moves.
test.describe("system bars: safe-area insets", () => {
  const TOP = 30;
  const BOTTOM = 20;
  const inset = (page: Page, top: number, bottom: number) =>
    page.evaluate(
      ([t, b]) => {
        document.documentElement.style.setProperty("--safe-area-inset-top", `${t}px`);
        document.documentElement.style.setProperty("--safe-area-inset-bottom", `${b}px`);
      },
      [top, bottom],
    );
  const top = (page: Page, locator: Locator) =>
    locator.evaluate((el) => el.getBoundingClientRect().top);

  test("AL01 and the language screen: the first control starts below the status bar", async ({
    page,
  }) => {
    await knowDevice(page, "fr");
    await page.goto("/fr/connexion");
    const link = page.getByRole("link", { name: text("fr").language.title });
    const before = await top(page, link);
    await inset(page, TOP, BOTTOM);
    await expect.poll(() => top(page, link)).toBe(before + TOP);
    await link.click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(text("fr").language.title);
    expect(await top(page, page.getByRole("heading", { level: 1 }))).toBeGreaterThanOrEqual(TOP);
  });

  test("the shell: the top bar and its title clear the status bar, the tab bar clears the gesture bar", async ({
    page,
  }) => {
    await signIn(page, "fr");
    const header = page.locator("header").first();
    const nav = page.getByRole("navigation", { name: text("fr").tabs.label });
    const h0 = (await header.boundingBox())?.height ?? 0;
    const n0 = (await nav.boundingBox())?.height ?? 0;
    expect(h0).toBe(56);
    await inset(page, TOP, BOTTOM);
    await expect.poll(async () => (await header.boundingBox())?.height).toBe(h0 + TOP);
    await expect.poll(async () => (await nav.boundingBox())?.height).toBe(n0 + BOTTOM);
    await expect
      .poll(() => top(page, page.getByRole("heading", { level: 1 })))
      .toBeGreaterThanOrEqual(TOP);
  });

  // Phone test of #201: the list scrolled under the transparent status bar because the top bar scrolled away with it.
  test("the shell: the top bar and the tab bar stay put while the content scrolls", async ({
    page,
  }) => {
    await signIn(page, "fr");
    await inset(page, TOP, BOTTOM);
    const header = page.locator("header").first();
    const nav = page.getByRole("navigation", { name: text("fr").tabs.label });
    // Make the page much taller than the screen, as a long AL04 list does.
    await page.evaluate(() => {
      const spacer = document.createElement("div");
      spacer.style.height = "3000px";
      document.getElementById("main")?.appendChild(spacer);
    });
    await page.evaluate(() => window.scrollTo(0, 1000));
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(500);
    const box = await header.boundingBox();
    expect(box?.y).toBe(0);
    expect(box?.height).toBe(56 + TOP);
    const navBox = await nav.boundingBox();
    const viewport = page.viewportSize()?.height ?? 0;
    expect((navBox?.y ?? 0) + (navBox?.height ?? 0)).toBe(viewport);
  });
});

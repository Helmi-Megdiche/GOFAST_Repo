import { expect, test, type Page } from "@playwright/test";
import { checkPage, fakeApi, LOCALES, me } from "./helpers";
import { ZONE_MAP } from "./zones-fixtures";

// BO2 (A01): the line at the top of every page of the back-office.

const bar = (page: Page) => page.locator("header").filter({ has: page.getByRole("search") });
const search = (page: Page) =>
  page.getByRole("searchbox", { name: "Rechercher un numéro, un client, un téléphone" });

test("BO2 a tracking number opens the orders, a name opens the customers", async ({ page }) => {
  await fakeApi(page, { me: me("agent") });
  await page.goto("/fr/reclamations");
  await search(page).fill("fg-7k4m-2qxp");
  await search(page).press("Enter");
  await expect(page).toHaveURL(/\/fr\/commandes\?tracking=FG-7K4M-2QXP$/);
  await expect(search(page)).toHaveValue("");
  await expect(search(page)).toBeFocused();
  await search(page).fill("Amel");
  await search(page).press("Enter");
  await expect(page).toHaveURL(/\/fr\/clients\?q=Amel$/);
  await expect(page.getByRole("searchbox", { name: "Rechercher un client" })).toHaveValue("Amel");
});

test("BO2 one 'Nouvelle commande', for the roles that take orders by phone; the cashier has no search", async ({
  page,
}) => {
  const api = await fakeApi(page, { me: me("agent") });
  await page.goto("/fr/commandes");
  const create = page.getByRole("link", { name: "Nouvelle commande" });
  await expect(create).toHaveCount(1);
  await create.click();
  await expect(page).toHaveURL(/\/fr\/commandes\/nouvelle$/);
  api.me = me("cashier");
  await page.goto("/fr/caisses");
  await expect(page.locator("main h1")).toBeVisible();
  await expect(page.getByRole("search")).toHaveCount(0);
  await expect(create).toHaveCount(0);
});

test("BO2 the bar stays at the top; the person's panel hangs under it and closes with Escape", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 500 });
  await fakeApi(page, { me: me("admin") });
  await page.goto("/fr/commandes");
  await expect(page.locator("main h1")).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 300));
  expect((await bar(page).boundingBox())!.y).toBe(0);
  const person = page.getByRole("button", { name: "Nadia B." });
  await person.click();
  await expect(page.getByRole("group", { name: "Compte" })).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Escape");
  await expect(person).toBeFocused();
  await expect(page.getByRole("group", { name: "Compte" })).toHaveCount(0);
});

test("BO2 what scrolls passes under the bar: the buttons of a map, the side column of a campaign", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 500 });
  await fakeApi(page, {
    me: me("admin"),
    handlers: [
      ({ method, path }) =>
        method === "GET" && path === "/v1/zones/map" ? { status: 200, body: ZONE_MAP } : undefined,
    ],
  });
  await page.goto("/fr/zones");
  const zoom = page.getByRole("button", { name: "Zoomer", exact: true });
  await zoom.evaluate((e) => window.scrollBy(0, e.getBoundingClientRect().top));
  await expect.poll(async () => (await zoom.boundingBox())!.y).toBeLessThan(20);
  expect((await bar(page).boundingBox())!.y).toBe(0);
  const onTop = await zoom.evaluate((e) => {
    const { left, top, width, height } = e.getBoundingClientRect();
    return document
      .elementFromPoint(left + width / 2, Math.max(top + height / 2, 1))
      ?.closest("header, main")!.tagName;
  });
  expect(onTop).toBe("HEADER");

  await page.goto("/fr/campagnes/nouvelle");
  await expect(page.locator("main h1")).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 300));
  for (const top of await page
    .locator("main .lg\\:sticky")
    .evaluateAll((all) => all.map((e) => e.getBoundingClientRect().top)))
    expect(top).toBeGreaterThanOrEqual(56);
});

test("BO2 a form with unsaved changes asks before the search leaves it, and the text stays", async ({
  page,
}) => {
  await fakeApi(page, { me: me("admin") });
  await page.goto("/fr/campagnes/nouvelle");
  await page.locator("main").getByRole("textbox").first().fill("Printemps");
  await search(page).fill("Amel");
  await search(page).press("Enter");
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page).toHaveURL(/\/campagnes\/nouvelle$/);
  await expect(search(page)).toHaveValue("Amel");
});

for (const locale of LOCALES)
  for (const width of [360, 900, 1280])
    test(`BO2 the bar has its room in ${locale.code} at ${width}: axe, no overflow`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await fakeApi(page, { me: me("admin") });
      await page.goto(`/${locale.code}/commandes`);
      await expect(page.locator("main h1")).toBeVisible();
      await checkPage(page, locale);
      // No control over another one.
      const boxes = await bar(page).evaluate((element) =>
        [...element.querySelectorAll("form, nav, a, button")]
          .filter((e) => e.checkVisibility() && !e.parentElement!.closest("form, nav, a, button"))
          .map((e) => e.getBoundingClientRect())
          .map(({ left, right }) => ({ left, right }))
          .sort((a, b) => a.left - b.left),
      );
      for (const [i, box] of boxes.slice(1).entries())
        expect(box.left).toBeGreaterThanOrEqual(boxes[i]!.right - 1);
    });

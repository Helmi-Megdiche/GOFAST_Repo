import { type Page, type Route } from "@playwright/test";
import fr from "@fastgo/i18n/fr";
import en from "@fastgo/i18n/en";
import { expect, test } from "./contract";
import { apiError } from "./contract-fixtures";
import { axe, LOCALES, noOverflow, shot, VIEWPORTS } from "./helpers";
import { catalog, funnelReply, ZONES } from "./funnel-api";

/**
 * GH-164: home, services and zones on the api adapter (playwright.api.config.ts). The server's
 * catalog read is answered by fake-api.ts, the browser's calls here. Fake data only.
 */

type Reply = { status: number; body?: unknown };

async function fakeApi(page: Page) {
  const checks: unknown[] = [];
  /** The next answers of the zone check, in order; then the default. */
  const next: (Reply | Promise<Reply>)[] = [];
  await page.route("**/v1/**", async (route: Route) => {
    const request = route.request();
    const key = `${request.method()} ${new URL(request.url()).pathname}`;
    const raw = request.postData();
    const body: unknown = raw ? JSON.parse(raw) : null;
    let planned: Reply | Promise<Reply> | undefined;
    if (key === "POST /v1/zone-checks") {
      checks.push(body);
      planned = next.shift();
    }
    const known = (await planned) ?? funnelReply(key, body);
    const reply = known ?? { status: 501 };
    await route.fulfill({
      status: reply.status,
      contentType: "application/json",
      body: JSON.stringify(reply.body ?? {}),
    });
  });
  return { checks, next };
}

const main = (page: Page) => page.locator("main");
const priceRow = (page: Page) =>
  main(page).getByRole("row").filter({ hasText: "Prix de départ" }).getByRole("cell");

test("GH-164 services shows the API's prices, an unlisted offer and a null fee", async ({
  page,
}) => {
  await page.goto("/fr/services");
  await expect(priceRow(page)).toHaveText([/15,000/, /10,000/, "Pas encore disponible."]);
  const extras = main(page).getByRole("listitem");
  await expect(extras.filter({ hasText: "Colis fragile" })).toContainText("1,100");
  await expect(extras.filter({ hasText: "Nouvelle tentative" })).toContainText("[TARIF]");
  await expect(extras.filter({ hasText: "Retour à l'expéditeur" })).toContainText("5,300");
  // T43 R505: the travel fee is announced with the other fees.
  await expect(extras.filter({ hasText: "Frais de déplacement" })).toContainText("5,400");
  await expect(main(page).getByText("Les prix ne peuvent pas être affichés")).toHaveCount(0);
});

test("GH-164 the home offer cards show the API's prices", async ({ page }) => {
  await fakeApi(page);
  await page.goto("/fr");
  const card = (name: string) =>
    main(page)
      .getByRole("listitem")
      .filter({ has: page.getByText(name, { exact: true }) });
  await expect(card("Express")).toContainText(/À partir de\s15,000/);
  await expect(card("Standard")).toContainText(/À partir de\s10,000/);
  await expect(card("Programmée")).toContainText("Pas encore disponible.");
});

for (const path of ["/en", "/en/services"]) {
  test(`GH-164 ${path}: the page does not wait, then says prices are unavailable`, async ({
    page,
  }) => {
    await fakeApi(page);
    await page.goto(path, { waitUntil: "commit" });
    // The fake answers after 1.5 s: the heading and the loading text are there before it.
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(main(page).getByText("Loading…").first()).toBeVisible();
    await expect(main(page).getByText("Prices cannot be shown right now.")).toHaveCount(0);
    await expect(main(page).getByText("Prices cannot be shown right now.")).toBeVisible();
    await expect(main(page).getByText("[PRICE] TND")).toHaveCount(3);
    if (path === "/en/services")
      await expect(main(page)).toContainText("[LIST TO BE VALIDATED BY Apex Delivery]");
    await expect(main(page).getByText("Loading…")).toHaveCount(0);
    await expect(main(page).getByText(/1[05]\.000/)).toHaveCount(0);
  });
}

test("FE-02 home and services announce the delays of the settings", async ({ page }) => {
  await fakeApi(page);
  await page.goto("/fr");
  const headings = main(page).getByRole("heading", { level: 3 });
  await expect(headings.filter({ hasText: "Moins de 6 h après l'enlèvement" })).toBeVisible();
  await expect(
    headings.filter({ hasText: "2 jours après l'enlèvement au plus tard" }),
  ).toBeVisible();

  await page.goto("/fr/services");
  const delays = main(page)
    .getByRole("row")
    .filter({ has: page.getByRole("rowheader", { name: fr.services.rows.delay, exact: true }) });
  await expect(delays.getByRole("cell")).toHaveText([
    /^Moins de 6\sh après l'enlèvement$/,
    /^2\sjours après l'enlèvement au plus tard$/,
    fr.offers.scheduled.delayCell,
  ]);
});

test("FE-02 with the catalog down the delays have no number", async ({ page }) => {
  await fakeApi(page);
  const unknown = en.offers.delayUnknown;
  await page.goto("/en");
  await expect(main(page).getByText("Prices cannot be shown right now.")).toBeVisible();
  const headings = main(page).getByRole("heading", { level: 3 });
  await expect(headings.filter({ hasText: unknown })).toHaveCount(2);

  await page.goto("/en/services");
  await expect(main(page).getByText("Prices cannot be shown right now.")).toBeVisible();
  const delays = main(page)
    .getByRole("row")
    .filter({ has: page.getByRole("rowheader", { name: en.services.rows.delay, exact: true }) });
  await expect(delays.getByRole("cell")).toHaveText([
    unknown,
    unknown,
    en.offers.scheduled.delayCell,
  ]);
});

async function openZones(page: Page) {
  const api = await fakeApi(page);
  await page.goto("/fr/zones");
  const select = page.getByRole("combobox", { name: "Délégation", exact: true });
  // The options come with the catalog, after hydration.
  await expect(select.getByRole("option", { name: "La Marsa" })).toBeAttached();
  const submit = page.getByRole("button", { name: "Vérifier" });
  return { ...api, select, submit };
}

test("GH-164 R201 zones: in zone, out of zone and the limit come from the API", async ({
  page,
}) => {
  const { checks, next, select, submit } = await openZones(page);
  await expect(main(page).getByRole("textbox")).toHaveCount(0);

  await submit.click();
  await expect(main(page).getByText("Choisissez la délégation de cette adresse.")).toBeVisible();
  expect(checks).toEqual([]);

  await select.selectOption(ZONES.tunis);
  await submit.click();
  await expect(
    main(page).getByText("Services disponibles : Express, Standard et Programmée."),
  ).toBeVisible();

  // A new pick takes the old answer off before the new one is asked.
  await select.selectOption(ZONES.outside);
  await expect(main(page).getByText("Cette adresse est desservie.")).toHaveCount(0);
  await submit.click();
  await expect(main(page).getByText("Nous n'y livrons pas encore.")).toBeVisible();

  next.push({ status: 429, body: apiError(429) });
  await submit.click();
  await expect(main(page).getByText("Trop de tentatives, réessayez plus tard.")).toBeVisible();

  next.push({ status: 500, body: apiError(500) });
  await submit.click();
  await expect(main(page).getByText("L'adresse ne peut pas être vérifiée")).toBeVisible();

  expect(checks).toEqual([
    { zone_id: ZONES.tunis },
    { zone_id: ZONES.outside },
    { zone_id: ZONES.outside },
    { zone_id: ZONES.outside },
  ]);
});

test("GH-164 zones: a late answer for another délégation is not shown", async ({ page }) => {
  const { next, select, submit } = await openZones(page);
  let answer: (reply: Reply) => void = () => {};
  next.push(new Promise<Reply>((resolve) => (answer = resolve)));
  await select.selectOption(ZONES.tunis);
  await submit.click();
  await expect(page.getByRole("button", { name: "Vérification…" })).toBeVisible();
  await select.selectOption(ZONES.outside);
  const late = page.waitForResponse("**/v1/zone-checks");
  answer({
    status: 200,
    body: {
      status: "in_zone",
      reason: null,
      services: ["express"],
      zone_id: ZONES.tunis,
      zone_name: "Bab Bhar",
    },
  });
  await (await late).finished();
  // Nothing of the old answer before the new one is asked.
  await page.waitForTimeout(300);
  await expect(main(page).getByText("Cette adresse est desservie.")).toHaveCount(0);
  await submit.click();
  await expect(main(page).getByText("Nous n'y livrons pas encore.")).toBeVisible();
  await expect(main(page).getByText("Cette adresse est desservie.")).toHaveCount(0);
});

test("GH-164 home: 'Voir le prix' hands the délégations to W11", async ({ page }) => {
  const api = await fakeApi(page);
  await page.goto("/fr");
  const departure = page.getByRole("group", { name: "Départ" });
  const arrival = page.getByRole("group", { name: "Arrivée" });
  await expect(departure.getByRole("option", { name: "La Marsa" })).toBeAttached();
  await departure.getByRole("textbox").fill("12 rue des Orangers");
  await departure.getByRole("combobox").selectOption(ZONES.marsa);
  await expect(departure.getByText("Adresse desservie.")).toBeVisible();
  await arrival.getByRole("combobox").selectOption(ZONES.outside);
  await expect(arrival.getByText("Cette adresse n'est pas encore desservie.")).toBeVisible();
  expect(api.checks).toEqual([{ zone_id: ZONES.marsa }, { zone_id: ZONES.outside }]);

  await page.getByRole("button", { name: "Voir le prix" }).click();
  await expect(page).toHaveURL(/\/fr\/commander\/expediteur$/);
  await expect(page.getByRole("combobox", { name: "Délégation", exact: true })).toHaveValue(
    ZONES.marsa,
  );
  await expect(page.getByRole("combobox", { name: "Adresse de collecte" })).toHaveValue(
    "12 rue des Orangers",
  );
  // W11 checks the délégation itself when it opens: no answer is handed over.
  await expect(page.getByRole("status").filter({ hasText: "Adresse desservie." })).toBeVisible();
  const draft = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("fg.order.draft.v1") ?? "null"),
  );
  expect(draft.sender.address).toMatchObject({ zoneId: ZONES.marsa, confirmed: true });
  expect(draft.recipient.address).toMatchObject({ zoneId: ZONES.outside, text: "", zone: null });
});

/** The home form filled with these délégations (none: that row stays empty), then "Voir le prix". */
async function seePrice(page: Page, from: string | null, to: string | null) {
  await page.goto("/fr");
  for (const [side, street, zone] of [
    ["Départ", "12 rue des Orangers", from],
    ["Arrivée", "4 avenue de la Plage", to],
  ] as const) {
    const row = page.getByRole("group", { name: side });
    await expect(row.getByRole("option", { name: "La Marsa" })).toBeAttached();
    if (!zone) continue;
    await row.getByRole("textbox").fill(street);
    await row.getByRole("combobox").selectOption(zone);
  }
  await page.getByRole("button", { name: "Voir le prix" }).click();
  await expect(page).toHaveURL(/\/fr\/commander\/expediteur$/);
  return page.getByRole("complementary");
}

test("FE-01 home: 'Voir le prix' with both addresses shows the lowest price at once", async ({
  page,
}) => {
  await fakeApi(page);
  const price = await seePrice(page, ZONES.marsa, ZONES.marsa);
  await expect(price).toContainText(/Dès\s11,800/);
  await expect(price).toContainText("4 avenue de la Plage");
  await expect(page.locator('input[name="landmark"]')).toHaveAttribute("autocomplete", "off");
  // R201: the departure becomes an address that is not served, and the price goes.
  await main(page).getByRole("combobox", { name: "Délégation" }).selectOption(ZONES.outside);
  await expect(main(page).getByText("Cette adresse n'est pas encore desservie.")).toBeVisible();
  await expect(price).not.toContainText("Dès");
});

test("R201 T04 W11 shows no price while the departure is not served", async ({ page }) => {
  await fakeApi(page);
  const price = await seePrice(page, ZONES.outside, ZONES.marsa);
  await expect(main(page).getByText("Cette adresse n'est pas encore desservie.")).toBeVisible();
  await expect(price).not.toContainText("Dès");
});

test("R201 T04 W11 shows no price while the departure is missing", async ({ page }) => {
  const api = await fakeApi(page);
  const price = await seePrice(page, null, ZONES.marsa);
  await expect(main(page).getByRole("option", { name: "La Marsa" })).toBeAttached();
  await page.waitForLoadState("networkidle");
  // Only the home form asked about the delivery: W11 does not until the departure is served.
  expect(api.checks).toEqual([{ zone_id: ZONES.marsa }]);
  await expect(price).not.toContainText("Dès");
});

test("R201 T04 W11 shows no price while the delivery is not served", async ({ page }) => {
  const api = await fakeApi(page);
  const price = await seePrice(page, ZONES.marsa, ZONES.outside);
  await expect(main(page).getByText("Adresse desservie.")).toBeVisible();
  // The last question was about the delivery, and its answer is in.
  await expect.poll(() => api.checks.at(-1)).toEqual({ zone_id: ZONES.outside });
  await page.waitForLoadState("networkidle");
  await expect(price).not.toContainText("Dès");
});

/**
 * GH-166: the form follows the mockup (Main). One labelled row per address with its placeholder and
 * its route mark, the délégation beside the street from md and under it on a phone, one hint.
 */
for (const { code, width } of [
  { code: "fr", width: 1440 },
  { code: "ar", width: 1440 },
  { code: "en", width: 1440 },
  { code: "fr", width: 360 },
  { code: "ar", width: 360 },
  { code: "en", width: 360 },
] as const) {
  test(`GH-166 home form ${code} ${width}: rows, placeholder, one hint, tap targets`, async ({
    page,
  }) => {
    const TEXT = {
      fr: {
        departure: "Départ",
        arrival: "Arrivée",
        street: "Rue, quartier ou ville",
        delegation: "Délégation",
        hint: "Écrivez la rue et le numéro, puis choisissez la délégation.",
      },
      ar: {
        departure: "من",
        arrival: "إلى",
        street: "الشارع أو الحي أو المدينة",
        delegation: "المعتمدية",
        hint: "اكتب النهج والرقم ثم اختر المعتمدية.",
      },
      en: {
        departure: "From",
        arrival: "To",
        street: "Street, area or city",
        delegation: "Delegation",
        hint: "Type the street and number, then choose the delegation.",
      },
    }[code];
    await page.setViewportSize({ width, height: 900 });
    await fakeApi(page);
    await page.goto(`/${code}`);
    const form = page.locator("form").filter({ has: page.getByRole("group") });
    await expect(form.locator(`option[value="${ZONES.marsa}"]`).first()).toBeAttached();
    await page.evaluate(() => document.fonts.ready);

    // One hint for both rows, read with each street.
    await expect(form.getByText(TEXT.hint)).toHaveCount(1);
    for (const name of [TEXT.departure, TEXT.arrival]) {
      const group = form.getByRole("group", { name, exact: true });
      const street = group.getByRole("textbox", { name, exact: true });
      const delegation = group.getByRole("combobox", { name: TEXT.delegation, exact: true });
      await expect(street).toHaveAttribute("placeholder", TEXT.street);
      await expect(street).toHaveAccessibleDescription(TEXT.hint);
      await expect(delegation.locator("option").first()).toHaveText(TEXT.delegation);
      const s = (await street.boundingBox())!;
      const d = (await delegation.boundingBox())!;
      // Tap targets: 48 px high, as in the mockup.
      expect(s.height).toBeGreaterThanOrEqual(48);
      expect(d.height).toBeGreaterThanOrEqual(48);
      if (width >= 768) {
        // Side by side, the délégation after the street in reading order.
        expect(d.y).toBe(s.y);
        if (code === "ar") expect(d.x + d.width).toBeLessThan(s.x);
        else expect(d.x).toBeGreaterThan(s.x + s.width);
      } else {
        // Stacked, same width.
        expect(d.y).toBeGreaterThan(s.y + s.height);
        expect(d.width).toBe(s.width);
      }
      // The status is there for screen readers and takes no room while it is empty.
      const status = group.getByRole("status");
      await expect(status).toBeEmpty();
      expect(await status.evaluate((el) => el.getBoundingClientRect().height)).toBe(0);
      expect(await status.evaluate((el) => getComputedStyle(el).marginTop)).toBe("0px");
    }

    // Keyboard order: street, délégation, street, délégation, button.
    const order: string[] = [];
    await form.getByRole("textbox").first().focus();
    for (let i = 0; i < 5; i += 1) {
      order.push(await page.evaluate(() => document.activeElement?.tagName ?? ""));
      await page.keyboard.press("Tab");
    }
    expect(order).toEqual(["INPUT", "SELECT", "INPUT", "SELECT", "BUTTON"]);
  });
}

for (const width of [1440, 360]) {
  test(`GH-166 home form ${width}: a failed list and a failed check keep the rows`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    const api = await fakeApi(page);
    // The browser's catalog read fails once: no délégation to pick, a retry button instead.
    let failed = false;
    await page.route("**/v1/services", async (route) => {
      if (failed) return route.fallback();
      failed = true;
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify(apiError(500)),
      });
    });
    await page.goto("/fr");
    const departure = page.getByRole("group", { name: "Départ", exact: true });
    await expect(
      departure.getByText("La liste des délégations ne peut pas être chargée."),
    ).toBeVisible();
    await expect(departure.getByRole("combobox")).toHaveCount(0);
    expect(await noOverflow(page), "failed list overflow").toBeLessThanOrEqual(0);
    await departure.getByRole("button", { name: "Réessayer" }).click();
    await expect(departure.locator(`option[value="${ZONES.marsa}"]`)).toBeAttached();

    // The zone check fails: the message and its retry sit under the row.
    api.next.push({ status: 500, body: apiError(500) });
    await departure.getByRole("combobox").selectOption(ZONES.marsa);
    await expect(
      departure.getByText("L'adresse ne peut pas être vérifiée pour le moment."),
    ).toBeVisible();
    expect(await noOverflow(page), "failed check overflow").toBeLessThanOrEqual(0);
    expect(await axe(page), "axe").toEqual([]);
    await departure.getByRole("button", { name: "Réessayer" }).click();
    await expect(departure.getByText("Adresse desservie.")).toBeVisible();
  });
}

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`GH-164 public pages ${locale.code} ${viewport.width}: no overflow, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await fakeApi(page);
      for (const [path, name] of [
        ["", "home"],
        ["/services", "services"],
        ["/zones", "zones"],
      ] as const) {
        await page.goto(`/${locale.code}${path}`);
        await expect(page.locator("h1")).toBeVisible();
        if (path !== "/services") {
          // The catalog is in the select: hydrated and read.
          await expect(
            page.locator(`option[value="${catalog().zones[0]?.id}"]`).first(),
          ).toBeAttached();
        }
        if (path !== "/zones") await expect(main(page).getByText(/15[.,]000/)).toBeVisible();
        await page.evaluate(() => document.fonts.ready);
        expect(await noOverflow(page), `${name} overflow`).toBeLessThanOrEqual(0);
        await shot(page, `GH-164-api-${name}-${locale.code}-${viewport.width}`);
        expect(await axe(page), `${name} axe`).toEqual([]);
      }
    });
  }
}

// The fake's catalog has values; /en is its outage, so the English values are unit tests.
const VALUES = {
  fr: [
    "14 h 00",
    "11 h 30",
    "Jusqu'à 5 kg, 40 cm par côté",
    "Jusqu'à 12,5 kg",
    "120 cm par côté au plus",
    "Produits dangereux.",
  ],
  ar: [
    "14:00",
    "11:30",
    "حتى 5 كغ، و40 سم لكل ضلع",
    "حتى 12,5 كغ",
    "120 سم لكل ضلع على الأكثر",
    "المواد الخطرة.",
  ],
} as const;

for (const lang of ["fr", "ar"] as const) {
  for (const viewport of VIEWPORTS) {
    test(`FE-02 FE-03 services in ${lang} at ${viewport.width} px: cut-off times, limits and forbidden objects`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await page.goto(`/${lang}/services`);
      for (const text of VALUES[lang]) await expect(main(page)).toContainText(text);
      expect(await noOverflow(page)).toBeLessThanOrEqual(0);
      expect(await axe(page)).toEqual([]);
    });
  }
}

test("FE-02 FE-03 an offer page shows its cut-off time and the forbidden objects", async ({
  page,
}) => {
  await fakeApi(page);
  await page.goto("/fr/services/express");
  await expect(main(page)).toContainText("14 h 00");
  await expect(main(page)).toContainText("Armes et munitions.");
  await expect(main(page)).not.toContainText("[LISTE");
});

// The fake's catalog announces 20 minutes and 72 h; /en is its outage.
test("FE-05 R205 R801 help: the times are the catalog's", async ({ page }) => {
  await fakeApi(page);
  await page.goto("/fr/aide");
  await expect(main(page)).toContainText("le prix est garanti 20 minutes.");
  await page.getByRole("button", { name: fr.help.topics.claims, exact: true }).click();
  await expect(main(page)).toContainText("Dans les 72 h qui suivent");
});

test("FE-05 help: with the catalog down the answers have no number and no error", async ({
  page,
}) => {
  await fakeApi(page);
  await page.goto("/en/aide");
  await page.waitForLoadState("networkidle");
  await expect(main(page)).toContainText(en.help.questions.price.aPlain);
  await expect(main(page).getByRole("alert")).toHaveCount(0);
});

test("FE-05 help: the server's page, read without JavaScript, has no number", async ({
  request,
}) => {
  const html = await (await request.get("/fr/aide")).text();
  expect(html).toContain("avec la durée pendant laquelle le prix est garanti");
  expect(html).not.toContain("garanti 20 minutes");
});

test("FE-05 help: the invoice answer says where each account finds its invoices", async ({
  page,
}) => {
  await page.goto("/fr/aide");
  await page.waitForLoadState("networkidle");
  await page.getByRole("button", { name: fr.help.topics.payment, exact: true }).click();
  await expect(main(page)).toContainText(fr.help.questions.invoice.aWithSpace);
  await expect(main(page)).toContainText("espace commerçant, rubrique Factures");
});

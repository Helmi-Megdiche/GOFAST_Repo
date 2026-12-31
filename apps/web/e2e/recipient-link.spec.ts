import type { Locator, Page } from "@playwright/test";
import { formatDateParts, messages } from "@fastgo/i18n";
import { axe, endOrder, ENDED_AT, ENDED_STATES, LOCALES, noOverflow, shot } from "./helpers";
import { expect, test } from "./texts";

// SUI-02 (R406, T11): the recipient's personal link, on the mock. The fixture token is of the mock order FG-7K4M-2QXP (in transit, code 4827).
const TOKEN = "Fx7kM2qPzR9tLw3NvB8cYa";
// SUI-03 mock scenarios (apps/web/src/lib/data/fixtures/tracking.ts): a failure with an open offer, the same with a window chosen, an ended order.
const FAILED = "Fx7kM2qPzR9tLw3NvB8cF1";
const CHOSEN = "Fx7kM2qPzR9tLw3NvB8cC2";
const ENDED = "Fx7kM2qPzR9tLw3NvB8cE3";
// LIV-08: the COD of the delivered order FG-5C3A-0001 was paid in cash.
const PAID = "Fx7kM2qPzR9tLw3NvB8cP4";
// DRIVER_POLL_MS and RECEIPT_POLL_MS of the app.
const DRIVER_POLL_MS = 30_000;
const RECEIPT_POLL_MS = 20_000;

/** WCAG contrast of an element's text against the first opaque background behind it. */
const contrastWithCard = (element: Locator) =>
  element.evaluate((node) => {
    const rgba = (color: string) => (color.match(/[\d.]+/g) ?? []).map(Number);
    const luminance = (color: string) => {
      const [r = 0, g = 0, b = 0] = rgba(color).map((channel) => {
        const c = channel / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    let behind: Element | null = node;
    while (behind && (rgba(getComputedStyle(behind).backgroundColor)[3] ?? 1) === 0)
      behind = behind.parentElement;
    const text = luminance(getComputedStyle(node).color);
    const back = luminance(
      behind ? getComputedStyle(behind).backgroundColor : "rgb(255, 255, 255)",
    );
    return (Math.max(text, back) + 0.05) / (Math.min(text, back) + 0.05);
  });

for (const locale of LOCALES) {
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 360, height: 800 },
  ]) {
    test(`SUI-02 D1: the personal link shows the time, the code and the history, ${locale.code} at ${viewport.width}px`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const response = await page.goto(`/${locale.code}/d/${TOKEN}`);
      const main = page.locator("main");
      await expect(page.getByTestId("delivery-code")).toHaveText("4827");
      await expect(page.getByTestId("delivery-code")).toHaveAttribute("dir", "ltr");
      await expect(main).toContainText("FG-7K4M-2QXP");
      // SUI-03 (spec over mockup): the position can be shared, but there is no "I will not be there", no neighbour, no refusal, and no rating before the delivery
      await expect(main.getByRole("button", { name: /position|موقعي/i })).toHaveCount(1);
      await expect(main.getByRole("button")).toHaveCount(1);
      await expect(main.getByTestId("slot-offer")).toHaveCount(0);
      await expect(page.locator("html")).toHaveAttribute("dir", locale.dir);
      await expect(page.locator("h1")).toHaveCount(1);
      expect(await noOverflow(page)).toBeLessThanOrEqual(0);
      // One column of 560 px, as wide as the phone on a phone.
      const column = await main.locator("> div").first().boundingBox();
      expect(column?.width).toBe(Math.min(560, viewport.width));
      // #504: the arrival time was white on white. The card is dark, its text light, and the ratio is at least the AA one.
      expect(await contrastWithCard(page.locator("h1"))).toBeGreaterThan(4.5);
      expect(await axe(page), "axe violations").toEqual([]);
      await shot(page, `D1-link-${locale.code}-${viewport.width}`);
      // the token is a bearer secret: no index, no referrer, no store
      const headers = response!.headers();
      expect(headers["cache-control"]).toBe("no-store");
      expect(headers["referrer-policy"]).toBe("no-referrer");
      await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
    });
  }
}

for (const locale of LOCALES) {
  test(`LIV-08: the recipient sees the receipt of the cash paid, ${locale.code} at 360px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await page.goto(`/${locale.code}/d/${PAID}`);
    const receipt = page.getByTestId("cash-receipt");
    await expect(receipt).toContainText(messages[locale.code].cashReceipt.youPaid);
    await expect(receipt).toContainText("FG-5C3A-0001");
    await expect(receipt).toContainText("75");
    await expect(page.locator("main")).not.toContainText(
      messages[locale.code].recipientLink.nothingToPay,
    );
    expect(await noOverflow(page)).toBeLessThanOrEqual(0);
    expect(await axe(page), "axe violations").toEqual([]);
  });
}

test("LIV-08: a receipt entered after the delivery shows by itself on the open page", async ({
  page,
}) => {
  await page.clock.install();
  await page.goto(`/fr/d/${TOKEN}`);
  await expect(page.getByTestId("delivery-code")).toBeVisible();
  /** Changes the mock "server" under the open page: the order, its parcels, or the event of a handover. */
  const server = (step: "cashDue" | "handedOver" | "entered") =>
    page.evaluate((step) => {
      const table = (key: string) => JSON.parse(localStorage.getItem(key) ?? "{}");
      const save = (key: string, value: unknown) =>
        localStorage.setItem(key, JSON.stringify(value));
      const orders = table("fg.mock.accountOrders");
      const parcels = table("fg.mock.parcels");
      const order = orders["FG-7K4M-2QXP"];
      const parcel = Object.values<{ id: string; orderCode: string; status: string }>(parcels).find(
        (p) => p.orderCode === order.code,
      )!;
      if (step === "cashDue")
        Object.assign(order, {
          paymentMode: "cashDelivery",
          freightPayer: "recipient",
          totalMillimes: 12_000,
        });
      if (step === "handedOver") {
        order.status = "delivered";
        parcel.status = "handed_over";
      }
      if (step === "entered") {
        const events = table("fg.mock.statusEvents");
        events.handed = {
          id: "handed",
          subjectType: "parcel",
          subjectId: parcel.id,
          toStatus: "handed_over",
          occurredAt: new Date().toISOString(),
        };
        save("fg.mock.statusEvents", events);
      }
      save("fg.mock.accountOrders", orders);
      save("fg.mock.parcels", parcels);
    }, step);
  await server("cashDue");
  await page.reload();
  await expect(page.getByTestId("delivery-code")).toBeVisible();
  const live = page.locator('main [aria-live="polite"]:empty');
  await expect(live).toHaveCount(1);
  // the page only notices the end of a delivery it saw begin: wait for its first driver read
  const [, onTheWay] = messages.fr.driverTracking.onTheWay.split("</name>");
  await expect(page.locator("main")).toContainText(onTheWay!.trim());
  await server("handedOver");
  // the driver read sees the delivery over and reads the link again: nothing to pay, no receipt yet
  await page.clock.fastForward(DRIVER_POLL_MS + 1000);
  await expect(page.locator("main")).toContainText(messages.fr.recipientLink.nothingToPay);
  await expect(page.getByTestId("cash-receipt")).toHaveCount(0);
  await server("entered");
  await page.clock.fastForward(RECEIPT_POLL_MS + 1000);
  await expect(page.locator('main [aria-live="polite"]').getByTestId("cash-receipt")).toBeVisible();
});

test("LIV-08: what the sender paid at the pickup is not on the recipient's link", async ({
  page,
}) => {
  await page.goto(`/fr/d/${ENDED}`);
  await expect(page.locator("main")).toContainText("FG-5A1D-0008");
  await expect(page.getByTestId("cash-receipt")).toHaveCount(0);
});

test("SUI-02 T11: a dead link is a page that does not say why, and shows no parcel", async ({
  page,
}) => {
  for (const dead of ["AAAAAAAAAAAAAAAAAAAAAA", "short"]) {
    await page.goto(`/fr/d/${dead}`);
    const main = page.locator("main");
    await expect(main).toContainText("Lien introuvable");
    await expect(main).not.toContainText("FG-");
    await expect(main).not.toContainText("expiré");
    expect(await axe(page), "axe violations").toEqual([]);
  }
  await shot(page, "D1-link-dead-fr");
});

const REASON = { fr: "Téléphone injoignable", ar: "تعذّر الاتصال بالهاتف" } as const;
const TODAY_OR_TOMORROW = { fr: /Aujourd'hui|Demain/, ar: /اليوم|غدًا/ } as const;

for (const locale of LOCALES) {
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 360, height: 800 },
  ]) {
    test(`T12 D3 D4: after a failed delivery the recipient picks a window, ${locale.code} at ${viewport.width}px`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await page.goto(`/${locale.code}/d/${FAILED}`);
      const offer = page.getByTestId("slot-offer");
      await expect(offer).toBeVisible();
      // the reason of the R502 list and the time to answer by; no "attempts left", no 48 h
      const main = page.locator("main");
      await expect(main).toContainText(REASON[locale.code]);
      await expect(main).not.toContainText(/48\s?(h|heures|hours)/);
      await expect(offer.getByRole("heading", { level: 3 }).first()).toContainText(
        TODAY_OR_TOMORROW[locale.code],
      );
      const confirm = offer.getByRole("button");
      await expect(confirm).toBeDisabled();
      expect(await noOverflow(page)).toBeLessThanOrEqual(0);
      expect(await axe(page), "axe violations").toEqual([]);
      await shot(page, `D4-offer-${locale.code}-${viewport.width}`);

      await offer.getByRole("radio").first().check();
      await expect(confirm).toBeEnabled();
      await confirm.click();
      const chosen = page.getByTestId("chosen-slot");
      await expect(chosen).toBeVisible();
      await expect(offer.getByRole("radio").first()).not.toBeChecked();
      expect(await axe(page), "axe violations").toEqual([]);
      await shot(page, `D3-chosen-${locale.code}-${viewport.width}`);

      // the choice is stored: a reload shows it
      const text = await chosen.innerText();
      await page.reload();
      await expect(page.getByTestId("chosen-slot")).toHaveText(text);
    });
  }
}

test("T12 a re-pick replaces the chosen window", async ({ page }) => {
  await page.goto(`/fr/d/${CHOSEN}`);
  const chosen = page.getByTestId("chosen-slot");
  await expect(chosen).toContainText("Créneau choisi");
  const before = await chosen.innerText();
  const radios = page.getByTestId("slot-offer").getByRole("radio");
  await radios.last().check();
  await page.getByTestId("slot-offer").getByRole("button").click();
  await expect(chosen).not.toHaveText(before);
});

test("T12 a delivery with no failure shows no offer; an ended order shows no way to act", async ({
  page,
}) => {
  await page.goto(`/fr/d/${TOKEN}`);
  await expect(page.getByTestId("delivery-code")).toBeVisible();
  await expect(page.getByTestId("slot-offer")).toHaveCount(0);
  await page.goto(`/fr/d/${ENDED}`);
  await expect(page.locator("main")).toContainText("FG-5A1D-0008");
  await expect(page.getByTestId("share-position")).toHaveCount(0);
  await expect(page.getByTestId("slot-offer")).toHaveCount(0);
  // ESP-07: the one thing left to do on an ended order is to rate it
  await expect(page.getByTestId("rating").getByRole("radio")).toHaveCount(5);
});

const amountAndCode = async (page: Page) => ({
  number: await page.locator("main").getByText("FG-7K4M-2QXP").first().innerText(),
  code: await page.getByTestId("delivery-code").innerText(),
});

test("T50 switching to Arabic keeps the tracking number and the code; the language is saved", async ({
  page,
}) => {
  await page.goto(`/fr/d/${TOKEN}`);
  const before = await amountAndCode(page);
  await page.getByRole("group", { name: "Langue" }).getByRole("link", { name: "عربي" }).click();
  await page.waitForURL(`**/ar/d/${TOKEN}`);
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  expect(await amountAndCode(page)).toEqual(before);
  expect(await axe(page), "axe violations").toEqual([]);
  // saved on the link: the same link in French now answers its own language on a reload of /ar
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("lang", "ar");
  await page.getByRole("group").getByRole("link", { name: "EN" }).click();
  await page.waitForURL(`**/en/d/${TOKEN}`);
  expect(await amountAndCode(page)).toEqual(before);
});

test.describe("D2 share the position", () => {
  test.use({ viewport: { width: 360, height: 800 } });

  test("the position is asked on the tap, then confirmed with a note", async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["geolocation"]);
    await context.setGeolocation({ latitude: 36.8, longitude: 10.18, accuracy: 25 });
    await page.goto(`/fr/d/${TOKEN}`);
    const card = page.getByTestId("share-position");
    await expect(card.getByRole("button", { name: "Partager ma position" })).toBeVisible();
    await card.getByRole("button", { name: "Partager ma position" }).click();
    await expect(card).toContainText("Position trouvée");
    await card.getByRole("textbox", { name: "Indication (facultatif)" }).fill("Porte verte");
    await card.getByRole("button", { name: "Confirmer ma position" }).click();
    await expect(card).toContainText("Position partagée à");
    // the note shows with the address
    await expect(page.locator("main")).toContainText("Porte verte");
    expect(await noOverflow(page)).toBeLessThanOrEqual(0);
    expect(await axe(page), "axe violations").toEqual([]);
    await shot(page, "D2-position-shared-fr-360");
  });

  test("a refused permission is a message, and the note can still be sent", async ({
    page,
    context,
  }) => {
    await context.clearPermissions();
    await page.addInitScript(() => {
      // Headless Chromium answers "denied" itself; make it explicit so the test does not depend on that.
      navigator.geolocation.getCurrentPosition = (_ok, fail) =>
        fail?.({ code: 1, message: "denied", PERMISSION_DENIED: 1 } as GeolocationPositionError);
    });
    await page.goto(`/fr/d/${TOKEN}`);
    const card = page.getByTestId("share-position");
    await card.getByRole("button", { name: "Partager ma position" }).click();
    await expect(card.getByText("Nous n'avons pas pu obtenir votre position")).toBeVisible();
    await expect(card.getByRole("button", { name: "Confirmer ma position" })).toHaveCount(0);
    await card.getByRole("textbox", { name: "Indication (facultatif)" }).fill("2e étage");
    await card.getByRole("button", { name: "Enregistrer l'indication" }).click();
    await expect(card).toContainText("Indication enregistrée");
    await expect(page.locator("main")).toContainText("2e étage");
    expect(await axe(page), "axe violations").toEqual([]);
  });
});

// ── Ended deliveries (D5): no arrival time any more, the outcome and when it happened. ──────────
const NOW = new Date("2026-12-26T09:00:00.000Z");
const ALL = ["fr", "ar", "en"] as const;
type Lang = (typeof ALL)[number];

const endedAt = (lang: Lang) =>
  formatDateParts(ENDED_AT, lang, "dateTime")
    .map((part) => part.text)
    .join("");

/** No arrival label, no time and no [HEURE]. */
async function expectNoArrival(page: Page, lang: Lang) {
  const main = page.locator("main");
  for (const gone of [
    messages[lang].recipientLink.arrival,
    messages[lang].recipientLink.arrivalEndOfDay,
    messages[lang].placeholders.time,
  ])
    await expect(main).not.toContainText(gone);
  await expect(main).not.toContainText(/14[\s\u00a0]?h[\s\u00a0]?20|14:20|2:20/);
}

for (const lang of ALL) {
  for (const ended of ENDED_STATES) {
    test(`D5 SUI-02: a ${ended.status} link says so with no arrival time, ${lang} at 360px`, async ({
      page,
    }) => {
      await page.clock.setFixedTime(NOW);
      await page.setViewportSize({ width: 360, height: 800 });
      await page.goto(`/${lang}/d/${TOKEN}`);
      await expect(page.getByTestId("delivery-code")).toBeVisible();
      await endOrder(page, ended.status, [ended.parcel]);
      await page.reload();
      const card = page.locator("h1").locator("..");
      await expect(page.locator("h1")).toHaveText(ended.text[lang]);
      await expect(card).toContainText(endedAt(lang));
      await expect(card).toContainText("FG-7K4M-2QXP");
      await expect(card).toContainText(messages[lang].orders.status[ended.status]);
      // "Delivery outcome: ... Details per parcel follow." is gone, and one parcel is not listed
      await expect(page.locator("main")).not.toContainText(
        /Issue de la livraison|Delivery outcome|نتيجة التوصيل/,
      );
      await expect(card.locator("li")).toHaveCount(0);
      await expectNoArrival(page, lang);
      await expect(
        page.locator("main").getByRole("link", { name: messages[lang].recipientLink.report }),
      ).toHaveAttribute("href", `/${lang}/contact?type=reclamation&n=FG-7K4M-2QXP`);
      expect(await noOverflow(page)).toBeLessThanOrEqual(0);
      expect(await axe(page), "axe violations").toEqual([]);
      await shot(page, `D5-link-${ended.status}-${lang}-360`);
    });
  }

  test(`D5 SUI-02: a partial delivery of two parcels lists each one, ${lang} at 360px`, async ({
    page,
  }) => {
    await page.clock.setFixedTime(NOW);
    await page.setViewportSize({ width: 360, height: 800 });
    await page.goto(`/${lang}/d/${TOKEN}`);
    await expect(page.getByTestId("delivery-code")).toBeVisible();
    await endOrder(page, "partially_delivered", ["handed_over", "returned"]);
    await page.reload();
    const line = (n: number, status: "handed_over" | "returned") =>
      messages[lang].tracking.parcelLine
        .replace("<n></n>", String(n))
        .replace("{status}", messages[lang].parcels.status[status]);
    await expect(page.locator("h1").locator("..").locator("li")).toHaveText([
      line(1, "handed_over"),
      line(2, "returned"),
    ]);
    await expectNoArrival(page, lang);
    expect(await noOverflow(page)).toBeLessThanOrEqual(0);
    expect(await axe(page), "axe violations").toEqual([]);
    await shot(page, `D5-link-two-parcels-${lang}-360`);
  });
}

test("D5 SUI-02: the count is of the parcels with that outcome; no history entry, no date", async ({
  page,
}) => {
  await page.clock.setFixedTime(NOW);
  await page.goto(`/fr/d/${TOKEN}`);
  await expect(page.getByTestId("delivery-code")).toBeVisible();
  await endOrder(page, "delivered", ["handed_over", "handed_over"], { history: false });
  await page.reload();
  await expect(page.locator("h1")).toHaveText("Vos 2 colis sont livrés");
  await expect(page.locator("h1").locator("..")).not.toContainText("2026");
});

test("D5 SUI-02: one parcel returned and one lost, the sentence speaks for some of them", async ({
  page,
}) => {
  await page.clock.setFixedTime(NOW);
  await page.goto(`/fr/d/${TOKEN}`);
  await expect(page.getByTestId("delivery-code")).toBeVisible();
  await endOrder(page, "returned", ["returned", "lost"]);
  await page.reload();
  await expect(page.locator("h1")).toHaveText("Une partie de vos colis est rendue à l'expéditeur");
});

test("D5 SUI-02: an open page whose delivery ends loses the arrival time by itself", async ({
  page,
}) => {
  await page.clock.install({ time: NOW });
  await page.goto(`/fr/d/${TOKEN}`);
  const main = page.locator("main");
  const [, onTheWay] = messages.fr.driverTracking.onTheWay.split("</name>");
  await expect(main).toContainText(onTheWay!.trim());
  await expect(main).toContainText(messages.fr.recipientLink.arrival);
  await endOrder(page, "delivered", ["handed_over"]);
  await page.clock.fastForward(DRIVER_POLL_MS + 1000);
  await expect(page.locator("h1")).toHaveText("Votre colis est livré");
  await expectNoArrival(page, "fr");
});

test("FE-06: a problem reported from the link opens a claim with the number filled", async ({
  page,
}) => {
  await page.goto("/fr/contact?type=reclamation&n=FG-7K4M-2QXP");
  await expect(page.locator("main select")).toHaveValue("claim");
  await expect(page.getByRole("textbox", { name: /suivi/i })).toHaveValue("FG-7K4M-2QXP");
});

test("D5 SUI-02: a delivery under way has no report button", async ({ page }) => {
  await page.goto(`/fr/d/${TOKEN}`);
  await expect(page.locator("main")).toContainText(messages.fr.recipientLink.arrival);
  await expect(
    page.locator("main").getByRole("link", { name: /Signaler un problème/ }),
  ).toHaveCount(0);
});

test("H1 H2: under way the title is the time; after a failure it is the failure, and no arrival is promised", async ({
  page,
}) => {
  // A fixed hour with several windows left today: later in the day the first day has one tile, and the second tile is under tomorrow.
  await page.clock.setFixedTime(NOW);
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto(`/fr/d/${TOKEN}`);
  const hero = page.locator("main [data-tone]");
  await expect(hero).toHaveAttribute("data-tone", "way");
  await expect(hero).toContainText(messages.fr.recipientLink.arrival);
  // C03: the coming step is there, and it is the only one not reached.
  await expect(page.locator("main ol li").last()).toHaveText(messages.fr.orders.status.delivered);

  await page.goto(`/fr/d/${FAILED}`);
  await expect(hero).toHaveAttribute("data-tone", "warning");
  await expect(page.locator("h1")).toHaveText(messages.fr.recipientLink.failure.title);
  await expect(page.locator("main")).not.toContainText(messages.fr.recipientLink.arrivalEndOfDay);
  // Windows on one line each, two a row, easy to touch.
  const tiles = page.getByTestId("slot-offer").locator("label");
  const [first, second] = [
    (await tiles.nth(0).boundingBox())!,
    (await tiles.nth(1).boundingBox())!,
  ];
  expect(first.y).toBe(second.y);
  expect(first.height).toBeGreaterThanOrEqual(48);
  expect(first.height).toBeLessThan(56);

  await page.goto(`/fr/d/${ENDED}`);
  await expect(hero).toHaveAttribute("data-tone", "success");
});

test("R501 H2: parcels going back to the sender are not on their way any more", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto(`/fr/d/${TOKEN}`);
  await expect(page.getByTestId("delivery-code")).toBeVisible();
  await endOrder(page, "in_transit", ["returning"], { history: false });
  await page.reload();
  const hero = page.locator("main [data-tone]");
  await expect(hero).toHaveAttribute("data-tone", "quiet");
  await expect(page.locator("h1")).toHaveText("Le colis repart chez l'expéditeur");
  await expectNoArrival(page, "fr");
  await expect(page.locator("main ol li").last()).toHaveText(messages.fr.orders.status.returned);
  // No driver comes any more: nothing asks where the recipient is.
  await expect(page.locator("main textarea, main input")).toHaveCount(0);
  expect(await axe(page), "axe violations").toEqual([]);
});

test("R501 H2: with one parcel delivered, the return of the other ends as a partial delivery", async ({
  page,
}) => {
  await page.goto(`/fr/d/${TOKEN}`);
  await expect(page.getByTestId("delivery-code")).toBeVisible();
  await endOrder(page, "in_transit", ["handed_over", "returning"], { history: false });
  await page.reload();
  await expect(page.locator("h1")).toHaveText("Le colis repart chez l'expéditeur");
  await expect(page.locator("main [data-tone] li")).toHaveText([/Remis/, /Retour/]);
  await expect(page.locator("main ol li").last()).toHaveText(
    messages.fr.orders.status.partially_delivered,
  );
});

test("H2: a failure on one of two parcels keeps the state of each", async ({ page }) => {
  await page.goto(`/fr/d/${FAILED}`);
  const hero = page.locator("main [data-tone]");
  await expect(hero).toHaveAttribute("data-tone", "warning");
  // What changes in the card while the page is open is read out.
  await expect(hero).toHaveAttribute("aria-live", "polite");
  await page.evaluate(() => {
    const all = JSON.parse(localStorage.getItem("fg.mock.parcels")!) as Record<
      string,
      { orderCode: string; status: string }
    >;
    Object.values(all).find((row) => row.orderCode === "FG-5A1Z-0012")!.status = "handed_over";
    localStorage.setItem("fg.mock.parcels", JSON.stringify(all));
  });
  await page.reload();
  await expect(hero).toHaveAttribute("data-tone", "warning");
  await expect(hero.locator("li")).toHaveText([/Remis/, /Remise ratée/]);
});

test.describe("H2 with JavaScript off", () => {
  test.use({ javaScriptEnabled: false });
  test("the link says what it needs instead of grey blocks", async ({ page }) => {
    await page.goto(`/fr/d/${TOKEN}`);
    await expect(page.locator("main noscript p")).toHaveText(messages.fr.recipientLink.noscript);
    await expect(page.locator("main [aria-hidden=true]")).toBeHidden();
  });
});

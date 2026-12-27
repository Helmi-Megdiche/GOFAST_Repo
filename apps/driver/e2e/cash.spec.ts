import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { formatMillimes } from "@fastgo/i18n/format";
import {
  DELIVERY_PARCEL_A,
  DELIVERY_PARCEL_B,
  DELIVERY_PARCEL_COD,
  DELIVERY_SECRETS,
  FIXTURE_DELIVERY_COD,
  FIXTURE_MISSIONS,
} from "../src/lib/data/fixtures/missions";
import {
  LOCALES,
  checkScreen,
  devCash,
  goOnDuty,
  putMissions,
  signIn,
  text,
  wholePage,
  type LocaleCase,
} from "./helpers";

const CODE_COD = "1593";
const arrived = { ...FIXTURE_DELIVERY_COD, status: "arrived" };
const PHOTO = path.join(import.meta.dirname, "fixtures", "photo.png");
/** Two parcels, 42,000 TND to collect, 15,000 of them for the second parcel. */
const twoParcels = {
  ...FIXTURE_MISSIONS.find((m) => m.id === "mis-2"),
  status: "arrived",
  cashMillimes: 42_000,
  parcelCash: { [DELIVERY_PARCEL_B]: 15_000 },
};
const setOffline = (page: Page, on: boolean) =>
  page.evaluate((value) => {
    if (value) localStorage.setItem("fg.driver.mock.offline", "1");
    else localStorage.removeItem("fg.driver.mock.offline");
  }, on);
const queued = (page: Page) =>
  page.evaluate(() =>
    Object.entries(localStorage)
      .filter(([k]) => k.startsWith("fg.driver.queue."))
      .flatMap(([, v]) => (JSON.parse(v) as { items: { kind: string }[] }).items),
  );

/** The first parcel is handed over by its code; the failure of the other one is filled in, not sent. */
async function handOneFailOther(page: Page, locale: LocaleCase) {
  const t = text(locale.code);
  // Without a position to wait for, a code is sent at once (CI8).
  await page.context().clearPermissions();
  await signIn(page, locale.code);
  await putMissions(page, { "mis-2": twoParcels });
  await goOnDuty(page, locale.code);
  await page.goto(`/${locale.code}/missions/mis-2/remise/${DELIVERY_PARCEL_A}`);
  for (const digit of DELIVERY_SECRETS[DELIVERY_PARCEL_A]!.code)
    await page.getByRole("button", { name: digit, exact: true }).click();
  await page.getByRole("button", { name: t.code.submit }).click();
  await expect(page).toHaveURL(/missions\/mis-2$/);
  await page.goto(`/${locale.code}/missions/mis-2/echec`);
  await page.getByRole("radio", { name: t.deliveryFail.reason.recipientAbsent }).check();
  await page.locator("#delivery-fail-photo").setInputFiles(PHOTO);
}

async function openCash(page: Page, locale: LocaleCase) {
  await signIn(page, locale.code);
  await page
    .getByRole("navigation", { name: text(locale.code).tabs.label })
    .getByRole("link", { name: text(locale.code).tabs.cash })
    .click();
}

for (const locale of LOCALES) {
  const t = text(locale.code);
  const money = (millimes: number) => formatMillimes(millimes, locale.code);
  const typed = (millimes: number) =>
    money(millimes)
      .replace(/\s?TND$/, "")
      .replace(/\u00a0/g, "");

  test.describe(`LIV-08 LIV-09 LIV-10 cash (${locale.code})`, () => {
    test("T27 LIV-08 a different amount needs a reason and is queued offline, then sent when the network is back", async ({
      page,
    }) => {
      await signIn(page, locale.code);
      await putMissions(page, { "mis-cod": arrived });
      await goOnDuty(page, locale.code);
      await page.goto(`/${locale.code}/missions/mis-cod/remise/${DELIVERY_PARCEL_COD}`);
      for (const digit of CODE_COD)
        await page.getByRole("button", { name: digit, exact: true }).click();
      await page.getByRole("button", { name: t.code.submit }).click();

      // AL12 comes before AL13, with the cash to collect.
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions/mis-cod/especes$`));
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.cashEntry.title);
      await expect(page.getByTestId("expected")).toContainText("48");
      await expect(page.getByText(t.cashEntry.recipientSees)).toBeVisible();
      await checkScreen(page, locale, "al12");

      // The network goes away. A different amount needs an amount and a reason; "other" needs a comment.
      await setOffline(page, true);
      const submit = page.getByRole("button", { name: t.cashEntry.submitDifferent });
      await submit.click();
      await expect(page.getByText(t.cashEntry.amountMissing)).toBeVisible();
      await expect(page.getByText(t.cashEntry.reasonMissing)).toBeVisible();
      await expect(page).toHaveURL(/especes$/);
      await page.getByLabel(t.cashEntry.amountLabel).fill(typed(40_000));
      await page.getByLabel(t.cashEntry.reasonLabel).selectOption("other");
      await submit.click();
      await expect(page.getByText(t.cashEntry.noteMissing)).toBeVisible();
      await page.getByLabel(t.cashEntry.noteLabel).fill("Pas de monnaie sur 50");
      await submit.click();

      // The entry waits in the persisted queue; the delivery ends on AL13.
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions/mis-cod/termine$`));
      expect(await queued(page)).toMatchObject([{ kind: "cash" }]);
      await page.reload();
      expect(await queued(page)).toHaveLength(1);

      // AL15: the banner on the list, the waiting actions, "Réessayer maintenant".
      await page.getByRole("link", { name: t.deliveryDone.next }).click();
      await page.getByRole("link", { name: new RegExp(t.offline.bannerOpen) }).click();
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      await expect(page.getByRole("list", { name: t.offline.listLabel })).toContainText(
        "FG-2B6F-9CTR",
      );
      await expect(page.getByRole("list", { name: t.offline.listLabel })).toContainText("40");
      await checkScreen(page, locale, "al15");
      await page.getByRole("button", { name: t.offline.retry }).click();
      // That run ended (the button says "sending" meanwhile) and the entry is still there.
      await expect(page.getByRole("button", { name: t.offline.retry })).toBeEnabled();
      await expect(page.getByRole("list", { name: t.offline.listLabel })).toBeVisible();
      await setOffline(page, false);
      await page.getByRole("button", { name: t.offline.retry }).click();
      await expect(page.getByText(t.offline.empty)).toBeVisible();
      expect(await queued(page)).toHaveLength(0);

      // The cash of the driver now holds the amount typed.
      await page
        .getByRole("navigation", { name: t.tabs.label })
        .getByRole("link", { name: t.tabs.cash })
        .click();
      await expect(page.getByTestId("cash-total")).toContainText(money(40_000));
    });

    test("T27 LIV-08 LIV-10 the last parcel handed over offline: AL12 opens at once, its entry waits behind the proof, both go when the network is back", async ({
      page,
    }) => {
      await signIn(page, locale.code);
      await putMissions(page, { "mis-cod": arrived });
      await goOnDuty(page, locale.code);
      await page.goto(`/${locale.code}/missions/mis-cod/remise/${DELIVERY_PARCEL_COD}`);
      await setOffline(page, true);
      for (const digit of CODE_COD)
        await page.getByRole("button", { name: digit, exact: true }).click();
      await page.getByRole("button", { name: t.code.submit }).click();

      // The proof waits; the cash is in the driver's hands, so AL12 opens without the server's answer.
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions/mis-cod/especes$`));
      await page.getByLabel(t.cashEntry.amountLabel).fill(typed(40_000));
      await page.getByLabel(t.cashEntry.reasonLabel).selectOption("paidLess");
      await page.getByRole("button", { name: t.cashEntry.submitDifferent }).click();
      await expect(page).toHaveURL(/termine$/);
      expect(await queued(page)).toMatchObject([{ kind: "proof" }, { kind: "cash" }]);

      await page.getByRole("link", { name: t.deliveryDone.next }).click();

      await setOffline(page, false);
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await page
        .getByRole("navigation", { name: t.tabs.label })
        .getByRole("link", { name: t.tabs.cash })
        .click();
      await expect(page.getByTestId("cash-total")).toContainText(money(40_000), {
        timeout: 15_000,
      });
      expect(await queued(page)).toHaveLength(0);
    });

    test("T27 LIV-08 'J'ai reçu ce montant' keeps the expected amount in the caisse", async ({
      page,
    }) => {
      await signIn(page, locale.code);
      await putMissions(page, { "mis-cod": arrived });
      await goOnDuty(page, locale.code);
      await page.goto(`/${locale.code}/missions/mis-cod/remise/${DELIVERY_PARCEL_COD}`);
      for (const digit of CODE_COD)
        await page.getByRole("button", { name: digit, exact: true }).click();
      await page.getByRole("button", { name: t.code.submit }).click();
      await page.getByRole("button", { name: t.cashEntry.asExpected }).click();
      await expect(page).toHaveURL(/termine$/);
      await page.getByRole("link", { name: t.deliveryDone.next }).click();
      await expect(page.getByRole("link", { name: new RegExp(t.offline.bannerOpen) })).toHaveCount(
        0,
      );
      await page
        .getByRole("navigation", { name: t.tabs.label })
        .getByRole("link", { name: t.tabs.cash })
        .click();
      await expect(page.getByTestId("cash-total")).toContainText(money(48_500));
    });

    test("T27 LIV-08 LIV-10 the last parcel failed: AL12 asks the cash of the parcel handed over only", async ({
      page,
    }) => {
      await handOneFailOther(page, locale);
      await page.getByRole("button", { name: t.deliveryFail.send }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions/mis-2/especes$`));
      await expect(page.getByTestId("expected")).toContainText(money(27_000));
      await expect(page.getByText(t.cashEntry.partialNote)).toBeVisible();
      await page.getByRole("button", { name: t.cashEntry.asExpected }).click();
      // Not AL13, which says the delivery was made.
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions$`));
      await expect(page.getByText(t.deliveryFail.doneNotice)).toBeVisible();
      await page
        .getByRole("navigation", { name: t.tabs.label })
        .getByRole("link", { name: t.tabs.cash })
        .click();
      await expect(page.getByTestId("cash-total")).toContainText(money(27_000));
    });

    test("T27 LIV-08 LIV-10 the last failure kept offline: once sent, the banner leads to AL12", async ({
      page,
    }) => {
      await handOneFailOther(page, locale);
      await setOffline(page, true);
      await page.getByRole("button", { name: t.deliveryFail.send }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions$`));
      await expect(page.getByText(t.deliveryFail.keptNotice)).toBeVisible();
      await setOffline(page, false);
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await page.getByRole("link", { name: new RegExp(t.offline.cashDueOpen) }).click();
      await expect(page.getByTestId("expected")).toContainText(money(27_000));
      await checkScreen(page, locale, "al12-partial");
    });

    test("T27 LIV-10 the last parcel handed over offline after a failure: AL12 waits for the server's amount", async ({
      page,
    }) => {
      await page.context().clearPermissions();
      await signIn(page, locale.code);
      await putMissions(page, { "mis-2": twoParcels });
      await goOnDuty(page, locale.code);
      await page.goto(`/${locale.code}/missions/mis-2/echec`);
      await page.getByRole("checkbox").first().uncheck();
      await page.getByRole("radio", { name: t.deliveryFail.reason.recipientAbsent }).check();
      await page.locator("#delivery-fail-photo").setInputFiles(PHOTO);
      await page.getByRole("button", { name: t.deliveryFail.send }).click();
      await expect(page).toHaveURL(/missions\/mis-2$/);
      await page.goto(`/${locale.code}/missions/mis-2/remise/${DELIVERY_PARCEL_A}`);
      await setOffline(page, true);
      for (const digit of DELIVERY_SECRETS[DELIVERY_PARCEL_A]!.code)
        await page.getByRole("button", { name: digit, exact: true }).click();
      await page.getByRole("button", { name: t.code.submit }).click();
      await expect(page).toHaveURL(/especes$/);
      await expect(page.getByText(t.cashEntry.partialWaiting)).toBeVisible();
      await expect(page.getByTestId("expected")).toHaveCount(0);
      await checkScreen(page, locale, "al12-waiting");
      await setOffline(page, false);
      await page.getByRole("button", { name: t.offline.retry }).click();
      await expect(page.getByTestId("expected")).toContainText(money(27_000));
    });

    test("T27 driver declares, the cashier counts with a gap, the driver disagrees with a reason and sees both receipts", async ({
      page,
    }) => {
      await openCash(page, locale);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.cash.emptyTitle);
      expect(await devCash(page, { method: "addLine", args: [74_000, "delivery"] })).toBe(true);
      expect(await devCash(page, { method: "addLine", args: [106_000, "pickup"] })).toBe(true);
      await page.reload();
      await expect(page.getByTestId("cash-total")).toContainText(money(180_000));
      await expect(page.getByText(t.cash.freight).first()).toBeVisible();
      await checkScreen(page, locale, "al16");

      await page.getByRole("link", { name: t.cash.handover }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.handover.title);
      await expect(page.getByLabel(t.handover.amountLabel)).toHaveValue(typed(180_000));
      await checkScreen(page, locale, "al17-declare");
      await page.getByRole("button", { name: t.handover.declare }).click();
      await expect(page.getByTestId("declared")).toContainText(money(180_000));
      await expect(page.getByText(t.handover.waitingBody)).toBeVisible();
      await checkScreen(page, locale, "al17-waiting");

      // The cashier counts 10 TND less and says why; the screen finds it by itself.
      expect(await devCash(page, { method: "count", args: [170_000, "billet abîmé"] })).toBe(true);
      await expect(page.getByTestId("counted")).toContainText(money(170_000), { timeout: 15_000 });
      await expect(page.getByTestId("gap")).toContainText(money(10_000));
      await expect(page.getByText("Hana")).toBeVisible();
      // R702 GH-466: a gap has a time to answer, after which GOFAST decides without the driver.
      await expect(
        page.getByText(t.handover.answerBefore.split("<when>")[0]!.trim()),
      ).toBeVisible();
      await checkScreen(page, locale, "al17-counted");
      await page.getByRole("button", { name: t.handover.disagree }).click();
      await page.getByRole("button", { name: t.handover.disagreeSend }).click();
      await expect(page.getByText(t.handover.reasonMissing)).toBeVisible();
      await page.getByLabel(t.handover.disagreeLabel).fill("J'ai remis 180 TND devant témoin");
      await page.getByRole("button", { name: t.handover.disagreeSend }).click();

      // Both receipts, from the session.
      await expect(page.getByText(t.handover.gapPendingTitle)).toBeVisible();
      const receipts = page.getByRole("listitem");
      await expect(receipts).toHaveCount(2);
      await expect(receipts.nth(0)).toContainText(t.handover.receipt.driver);
      await expect(receipts.nth(1)).toContainText(t.handover.receipt.cashier);
      await expect(receipts.first()).toContainText("RC-");
      await checkScreen(page, locale, "al17-done");
    });

    test("T27 R702 GH-466 a gap settled without the driver is linked from the caisse and can still be answered", async ({
      page,
    }) => {
      await openCash(page, locale);
      expect(await devCash(page, { method: "addLine", args: [74_000, "delivery"] })).toBe(true);
      await page.reload();
      await page.getByRole("link", { name: t.cash.handover }).click();
      await page.getByRole("button", { name: t.handover.declare }).click();
      await expect(page.getByText(t.handover.waitingBody)).toBeVisible();
      expect(await devCash(page, { method: "count", args: [70_000, "billet abîmé"] })).toBe(true);
      expect(await devCash(page, { method: "settleWithout", args: [] })).toBe(true);

      await page.goto(`/${locale.code}/caisse`);
      await expect(page.getByRole("heading", { name: t.cash.settledTitle })).toBeVisible();
      await checkScreen(page, locale, "al16-settled-without");
      await page.getByRole("link", { name: t.cash.settledOpen, exact: true }).click();
      await expect(page.getByText(t.handover.settledWithout)).toBeVisible();
      await checkScreen(page, locale, "al17-settled-without");
      await page.getByRole("button", { name: t.handover.agree, exact: true }).click();
      await expect(page.getByRole("heading", { name: t.handover.lateTitle })).toBeVisible();
      await expect(page.getByRole("listitem")).toHaveCount(2);
      await page.goto(`/${locale.code}/caisse`);
      await expect(page.getByText(t.cash.emptyTitle)).toBeVisible();
      await expect(page.getByRole("heading", { name: t.cash.settledTitle })).toHaveCount(0);
    });

    test("T45 R701 the caisse shows the warning near the ceiling and the block at the ceiling", async ({
      page,
    }) => {
      await openCash(page, locale);
      // 84 % of the private-customer ceiling (the domain's provisional warning level is 80 %).
      expect(await devCash(page, { method: "addLine", args: [420_000, "pickup"] })).toBe(true);
      await page.reload();
      await expect(page.getByTestId("ceiling-b2c-warn")).toBeVisible();
      await expect(page.getByTestId("ceiling-b2c-reached")).toHaveCount(0);
      await expect(page.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "84");
      await checkScreen(page, locale, "al16-warn");

      expect(await devCash(page, { method: "addLine", args: [80_000, "pickup"] })).toBe(true);
      await page.reload();
      await expect(page.getByTestId("ceiling-b2c-reached")).toBeVisible();
      await expect(page.getByTestId("ceiling-b2c-warn")).toHaveCount(0);
      await expect(page.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "100");
      // The page scrolls here: as tall as the page, so that the tab bar does not half cover the handover link for axe.
      await wholePage(page);
      await checkScreen(page, locale, "al16-reached");
    });
  });
}

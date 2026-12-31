import type { Page } from "@playwright/test";
import { expect, test } from "./contract";
import { apiError } from "./contract-fixtures";
import { ORDER_ID, ORDER_NUMBER, ZONES } from "./funnel-api";
import { axe, MORNING, noOverflow } from "./helpers";
import { COD, copyOf, recurringApi, RECURRING_ID, recurringOf, waitingOne } from "./recurring-fake";

/**
 * CMD-11 recurring orders on the API adapter (R205, R202). Every /v1 call is answered here with
 * page.route. The clock is Wednesday 4 Nov 2026, 09:30 in Tunis. Fake names and phones only.
 */

const CREATE = "POST /v1/recurring-orders";
const ONE = `/v1/recurring-orders/${RECURRING_ID}`;
const YES = `POST ${ONE}/days/2026-11-04/order`;
const NEW = `/compte/commandes/recurrentes/nouvelle?commande=${ORDER_NUMBER}`;
const LIST = "/compte/commandes/recurrentes";

const main = (page: Page) => page.locator("main");
const button = (page: Page, name: string) => main(page).getByRole("button", { name, exact: true });
const total = (page: Page) => main(page).getByTestId("day-total");
const waiting = (page: Page) => main(page).getByTestId("waiting-day");
const day = (page: Page, name: string) => main(page).getByRole("checkbox", { name, exact: true });
const terms = (page: Page) => main(page).getByRole("checkbox", { name: /CGV/ });

/** Monday, 14 h to 16 h, cash at pickup, terms accepted. */
async function fill(page: Page, payment = /Espèces à l'enlèvement/) {
  await day(page, "Lundi").check();
  await main(page).getByRole("radio", { name: /De 14/ }).check();
  await main(page).getByRole("radio", { name: payment }).check();
  await terms(page).check();
}

async function openNew(page: Page, path = `/fr${NEW}`) {
  await page.goto(path);
  await expect(day(page, "Lundi")).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  await page.clock.install({ time: MORNING });
});

test("CMD-11 R205 R206: from a delivered order, activate with the exact quote and body", async ({
  page,
}) => {
  const api = await recurringApi(page);
  await page.goto(`/fr/compte/commandes/${ORDER_NUMBER}`);
  await main(page).getByRole("link", { name: "Répéter cette commande" }).click();
  await expect(page).toHaveURL(new RegExp(`recurrentes/nouvelle\\?commande=${ORDER_NUMBER}$`));
  await expect(main(page).getByText("Choisissez les jours et l'horaire")).toBeVisible();
  expect(api.calls("POST /v1/quotes")).toHaveLength(0);

  await button(page, "Activer").click();
  await expect(main(page).getByText("Choisissez au moins un jour.")).toBeVisible();
  await expect(day(page, "Lundi")).toBeFocused();
  await fill(page);
  await day(page, "Mercredi").check();
  await expect(total(page)).toContainText("12,750 TND");
  await expect(main(page).getByTestId("first-pickup")).toContainText("mercredi 4 novembre");
  await button(page, "Activer").click();

  await expect(page).toHaveURL(new RegExp(`${LIST}\\?activee=1$`));
  await expect(main(page).getByText("Commande récurrente activée.")).toBeVisible();
  const quoted = api.calls("POST /v1/quotes").at(-1)!.body;
  expect(quoted).toEqual({
    service: "standard",
    parcel_type: "small",
    parcels: [{ weight_g: 2500 }],
    packaging: false,
    fragile: false,
    declared_value_millimes: null,
    departure: { text: "Avenue Habib Bourguiba", landmark: "Porte bleue", zone_id: ZONES.tunis },
    arrival: { text: "Rue Ibn Khaldoun", landmark: "", zone_id: ZONES.marsa },
    // Wednesday, today, 14 h in Tunis: the first day after now.
    pickup_start_at: "2026-11-04T13:00:00.000Z",
  });
  const [sent] = api.calls(CREATE);
  expect(api.calls(CREATE)).toHaveLength(1);
  expect(sent!.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
  expect(sent!.body).toEqual({
    source_order_id: ORDER_ID,
    weekdays: [1, 3],
    pickup_start: "14:00",
    pickup_end: "16:00",
    payment_mode: "cashPickup",
    freight_payer_accepted: false,
    quote_id: expect.any(String),
    accepted_total_millimes: 12_750,
    terms_accepted: true,
  });
  expect(api.state.unexpected).toEqual([]);
});

test("CMD-11 R205: a change of day or window asks the price of the new first day", async ({
  page,
}) => {
  const api = await recurringApi(page);
  await openNew(page);
  await fill(page);
  await expect(total(page)).toContainText("12,750 TND");
  api.state.quote = { total: 14_000 };
  await main(page).getByRole("radio", { name: /De 09/ }).check();
  // The person changed it: the new price is simply shown, nothing to accept.
  await expect(total(page)).toContainText("14,000 TND");
  await expect(button(page, "Accepter le nouveau prix")).toHaveCount(0);
  expect(api.calls("POST /v1/quotes").map((c) => c.body)).toMatchObject([
    { pickup_start_at: "2026-11-09T13:00:00.000Z" },
    { pickup_start_at: "2026-11-09T08:00:00.000Z" },
  ]);
  expect(api.calls(CREATE)).toHaveLength(0);
});

test("CMD-11 R205: an expired quote is asked again and the new price needs a yes", async ({
  page,
}) => {
  const api = await recurringApi(page);
  await openNew(page);
  await fill(page);
  await expect(total(page)).toContainText("12,750 TND");
  api.state.quote = { total: 13_100 };
  await page.clock.fastForward("16:00");
  await expect(total(page)).toContainText("13,100 TND");
  await expect(main(page).getByText("Le prix a changé")).toContainText("12,750 TND");
  await expect(button(page, "Activer")).toHaveAttribute("aria-disabled", "true");
  await button(page, "Activer").click({ force: true });
  expect(api.calls(CREATE)).toHaveLength(0);
  await button(page, "Accepter le nouveau prix").click();
  await button(page, "Activer").click();
  await expect(page).toHaveURL(new RegExp(LIST));
  expect(api.calls(CREATE)[0]!.body).toMatchObject({ accepted_total_millimes: 13_100 });
});

for (const [name, shownFirst] of [
  ["expires after a day is added", false],
  ["warning stays when a day is added", true],
] as const) {
  test(`CMD-11 R205: same first pickup, the price ${name}`, async ({ page }) => {
    const api = await recurringApi(page);
    await openNew(page);
    await fill(page);
    await expect(total(page)).toContainText("12,750 TND");
    if (!shownFirst) await day(page, "Mardi").check();
    api.state.quote = { total: 13_100 };
    await page.clock.fastForward("16:00");
    await expect(total(page)).toContainText("13,100 TND");
    await expect(main(page).getByTestId("changed-price")).toContainText("12,750 TND");
    if (shownFirst) await day(page, "Mardi").check();
    await expect(button(page, "Accepter le nouveau prix")).toBeVisible();
    await expect(button(page, "Activer")).toHaveAttribute("aria-disabled", "true");
    await button(page, "Activer").click({ force: true });
    expect(api.calls(CREATE)).toHaveLength(0);
  });
}

const NEW_RETURN_FEE = {
  total: 12_750,
  fees: { retry_fee_millimes: 0, return_fee_millimes: 6_000, travel_fee_millimes: 5_200 },
};

for (const screen of ["new", "waiting"] as const) {
  test(`CMD-11 R205 R607: ${screen} screen, only a fee moves: it is named and the freight yes falls`, async ({
    page,
  }) => {
    await recurringApi(page, {
      list: [{ ...waitingOne(), payment_mode: "cashDelivery" }],
    }).then(async (api) => {
      if (screen === "new") {
        await openNew(page);
        await fill(page, /Espèces à la livraison/);
      } else {
        await page.goto(`/fr${LIST}`);
        await button(page, "Voir le prix du jour").click();
      }
      await expect(total(page)).toContainText("12,750 TND");
      const box = main(page).getByRole("checkbox", { name: /si le destinataire refuse/ });
      await box.check();
      api.state.quote = NEW_RETURN_FEE;
      await page.clock.fastForward("16:00");
      const warning = main(page).getByTestId("changed-price");
      await expect(warning).toContainText(
        "Frais de retour : 5,300 TND avant, 6,000 TND maintenant.",
      );
      await expect(warning).not.toContainText("12,750");
      await expect(warning.getByTestId("changed-fees").locator("p")).toHaveCount(1);
      await expect(box).not.toBeChecked();
    });
  });
}

for (const [reason, words] of [
  ["creditLimitExceeded", "dépasserait l'encours autorisé"],
  ["invoiceOverdue", "Une facture est en retard"],
  ["contractRequired", "Tant que le contrat n'est pas validé"],
  ["returnFeeDue", "frais de retour doit être réglé"],
  ["slotInvalid", "n'est plus accepté"],
] as const) {
  test(`CMD-11: a yes refused with ${reason} names only what the day's card offers`, async ({
    page,
  }) => {
    const api = await recurringApi(page, { list: [waitingOne()] });
    await page.goto(`/fr${LIST}`);
    await button(page, "Voir le prix du jour").click();
    await expect(total(page)).toContainText("12,750 TND");
    api.state.next.set(YES, [
      { status: 422, body: apiError(422, [{ name: "payment_mode", reason }]) },
    ]);
    await button(page, "Commander à ce prix").click();
    const alert = waiting(page).getByRole("alert");
    await expect(alert).toContainText(words);
    await expect(alert).toContainText("arrêtez et répétez la commande avec");
    await expect(alert).not.toContainText("Choisissez");
  });
}

for (const [name, reply] of [
  [
    "quoteChanged",
    { status: 422, body: apiError(422, [{ name: "quote_id", reason: "quoteChanged" }]) },
  ],
  ["an expired quote", { status: 410, body: apiError(410) }],
] as const) {
  test(`CMD-11 R205: ${name} on activate shows the new price and sends nothing alone`, async ({
    page,
  }) => {
    const api = await recurringApi(page);
    await openNew(page);
    await fill(page);
    await expect(total(page)).toContainText("12,750 TND");
    api.state.next.set(CREATE, [reply]);
    api.state.quote = { total: 13_100 };
    await button(page, "Activer").click();
    await expect(total(page)).toContainText("13,100 TND");
    await expect(main(page).getByText("Le prix vient d'être recalculé")).toBeVisible();
    await expect(button(page, "Accepter le nouveau prix")).toBeVisible();
    expect(api.calls(CREATE)).toHaveLength(1);
    await button(page, "Accepter le nouveau prix").click();
    await button(page, "Activer").click();
    await expect(page).toHaveURL(new RegExp(LIST));
    const [first, second] = api.calls(CREATE);
    expect(second!.body).toMatchObject({ accepted_total_millimes: 13_100 });
    expect(second!.idempotencyKey).not.toBe(first!.idempotencyKey);
  });
}

test("CMD-11 R202: a lost answer is sent again with the same key and body; a double tap sends once", async ({
  page,
}) => {
  const api = await recurringApi(page);
  await openNew(page);
  await fill(page);
  await expect(total(page)).toContainText("12,750 TND");
  api.state.next.set(CREATE, ["cut"]);
  await button(page, "Activer").dblclick();
  await expect(main(page).getByText("La réponse ne nous est pas parvenue.")).toBeVisible();
  await expect(day(page, "Lundi")).toBeDisabled();
  expect(api.calls(CREATE)).toHaveLength(1);
  await button(page, "Réessayer").click();
  await expect(page).toHaveURL(new RegExp(`${LIST}\\?activee=1$`));
  const [first, second] = api.calls(CREATE);
  expect(second!.idempotencyKey).toBe(first!.idempotencyKey);
  expect(second!.body).toEqual(first!.body);
});

test("CMD-11 R202: a retry told the first call still runs keeps the key", async ({ page }) => {
  const api = await recurringApi(page);
  await openNew(page);
  await fill(page);
  await expect(total(page)).toContainText("12,750 TND");
  const busy = apiError(409, [{ name: "request", reason: "busy" }]);
  api.state.next.set(CREATE, ["cut", { status: 409, body: busy }]);
  await button(page, "Activer").click();
  await button(page, "Réessayer").click();
  await expect.poll(() => api.calls(CREATE).length).toBe(2);
  await expect(main(page).getByText("La réponse ne nous est pas parvenue.")).toBeVisible();
  await button(page, "Réessayer").click();
  await expect(page).toHaveURL(new RegExp(`${LIST}\\?activee=1$`));
  const keys = api.calls(CREATE).map((call) => call.idempotencyKey);
  expect(new Set(keys).size).toBe(1);
});

test("CMD-11 R607: a refusal is said in words; cash on delivery needs its own yes", async ({
  page,
}) => {
  const api = await recurringApi(page);
  await openNew(page);
  await fill(page, /Espèces à la livraison/);
  await expect(total(page)).toContainText("12,750 TND");
  await button(page, "Activer").click();
  await expect(main(page).getByText("Acceptez ces conditions pour payer")).toBeVisible();
  expect(api.calls(CREATE)).toHaveLength(0);
  await main(page)
    .getByRole("checkbox", { name: /si le destinataire refuse/ })
    .check();
  api.state.next.set(CREATE, [
    { status: 422, body: apiError(422, [{ name: "recurring_orders", reason: "tooMany" }]) },
  ]);
  await button(page, "Activer").click();
  await expect(main(page).getByText("Vous avez déjà 20 commandes")).toBeVisible();
  expect(api.calls(CREATE)[0]!.body).toMatchObject({
    payment_mode: "cashDelivery",
    freight_payer_accepted: true,
  });
});

test("CMD-11: a merchant sees the repeated COD and may pay on account", async ({ page }) => {
  const api = await recurringApi(page, { kind: "merchant" });
  api.state.copy = copyOf(COD);
  await openNew(page, `/fr/pro/commandes/recurrentes/nouvelle?commande=${ORDER_NUMBER}`);
  await expect(main(page).getByTestId("recurring-cod")).toContainText("35,000 TND");
  await expect(main(page).getByTestId("recurring-cod")).toContainText(
    "Le même montant sera encaissé à chaque commande.",
  );
  await fill(page, /Compte client/);
  await expect(total(page)).toContainText("12,750 TND");
  await button(page, "Activer").click();
  await expect(page).toHaveURL(/\/pro\/commandes\/recurrentes\?activee=1$/);
  expect(api.calls(CREATE)[0]!.body).toMatchObject({ payment_mode: "account" });
});

for (const [status, service] of [
  ["confirmed", "standard"],
  ["delivered", "scheduled"],
] as const) {
  test(`CMD-11: a ${status} ${service} order cannot be repeated`, async ({ page }) => {
    const api = await recurringApi(page, { status });
    api.state.copy = { ...copyOf(), service };
    await page.goto(`/fr${NEW}`);
    await expect(main(page).getByText("Cette commande ne peut pas être répétée.")).toBeVisible();
    await expect(button(page, "Activer")).toHaveCount(0);
  });
}

test("CMD-11: the empty list says how to start one, and both orders lists link to it", async ({
  page,
}) => {
  await recurringApi(page);
  await page.goto("/fr/compte/commandes");
  await main(page).getByRole("link", { name: "Commandes récurrentes" }).click();
  await expect(main(page).getByText("Aucune commande récurrente.")).toBeVisible();
  await expect(main(page).getByText("Répéter cette commande")).toBeVisible();
});

test("CMD-11 R205: a waiting day shows old and new price, and a yes orders at the new one", async ({
  page,
}) => {
  const api = await recurringApi(page, { list: [waitingOne()] });
  await page.goto(`/fr${LIST}`);
  await expect(waiting(page)).toContainText("mercredi 4 novembre");
  await expect(waiting(page)).toContainText("Le prix ou les frais ont changé");
  expect(api.calls("POST /v1/quotes")).toHaveLength(0);
  await button(page, "Voir le prix du jour").click();
  await expect(main(page).getByTestId("price-before")).toContainText("11,500 TND");
  // Side by side at the normal size; one under the other, no number cut, at the phone's largest text size.
  const amounts = main(page).locator("[data-testid=price-before], [data-testid=price-now]");
  await expect(amounts.nth(1)).toContainText("TND");
  const look = () =>
    amounts.evaluateAll((all) =>
      all.map((amount) => ({
        top: Math.round(amount.getBoundingClientRect().top),
        lines: amount.querySelector("[dir=ltr]")!.getClientRects().length,
      })),
    );
  const [before, now] = await look();
  expect(before!.top).toBe(now!.top);
  await page.setViewportSize({ width: 360, height: 800 });
  const large = await page.addStyleTag({
    content: "html{overflow-wrap:break-word} [data-testid^=price-]{font-size:32px}",
  });
  const [largeBefore, largeNow] = await look();
  expect([largeBefore!.lines, largeNow!.lines]).toEqual([1, 1]);
  expect(largeNow!.top).toBeGreaterThan(largeBefore!.top);
  await large.evaluate((style) => (style as HTMLElement).remove());
  await expect(main(page).getByTestId("price-now")).toContainText("12,750 TND");
  await expect(total(page)).toContainText("12,750 TND");
  // only the return fee moved: 4,800 agreed, 5,300 today
  await expect(main(page).getByTestId("changed-fees")).toContainText(
    "Frais de retour : 4,800 TND avant, 5,300 TND maintenant.",
  );
  await expect(main(page).getByTestId("changed-fees").locator("p")).toHaveCount(1);
  await expect(waiting(page).getByTestId("driver-calls")).toContainText("+216 20 000 000");
  await button(page, "Commander à ce prix").dblclick();
  await expect(main(page).getByText("Commande passée. Ce prix sera utilisé")).toBeVisible();
  await expect(waiting(page)).toHaveCount(0);
  expect(api.calls("POST /v1/quotes")[0]!.body).toMatchObject({
    pickup_start_at: "2026-11-04T13:00:00Z",
  });
  expect(api.calls(YES)).toHaveLength(1);
  expect(api.calls(YES)[0]!.body).toEqual({
    quote_id: expect.any(String),
    accepted_total_millimes: 12_750,
    freight_payer_accepted: false,
  });
  expect(api.calls(YES)[0]!.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
  expect(api.state.unexpected).toEqual([]);
});

test("CMD-11 R607: a yes to cash on delivery accepts the new freight amount first", async ({
  page,
}) => {
  const api = await recurringApi(page, {
    list: [{ ...waitingOne(), payment_mode: "cashDelivery" }],
  });
  await page.goto(`/fr${LIST}`);
  await button(page, "Voir le prix du jour").click();
  const box = waiting(page).getByRole("checkbox", { name: /si le destinataire refuse/ });
  await expect(waiting(page)).toContainText("le port (12,750 TND)");
  await button(page, "Commander à ce prix").click();
  await expect(waiting(page).getByText("Acceptez ces conditions pour payer")).toBeVisible();
  await expect(box).toBeFocused();
  expect(api.calls(YES)).toHaveLength(0);
  await box.check();
  await button(page, "Commander à ce prix").click();
  await expect(main(page).getByText("Commande passée.")).toBeVisible();
  expect(api.calls(YES)).toHaveLength(1);
  expect(api.calls(YES)[0]!.body).toMatchObject({ freight_payer_accepted: true });
});

for (const [name, field, words] of [
  ["alreadyActive", "recurring_orders", "Cette commande est déjà répétée avec ces jours"],
  ["notRepeatable", "promo_code", "Un prix avec un code promo ne peut pas être répété."],
] as const) {
  test(`CMD-11 R205: the refusal ${field} ${name} is said in words`, async ({ page }) => {
    const api = await recurringApi(page);
    await openNew(page);
    await fill(page);
    await expect(total(page)).toContainText("12,750 TND");
    await expect(main(page).getByTestId("driver-calls")).toContainText("+216 20 000 000");
    api.state.next.set(CREATE, [
      { status: 422, body: apiError(422, [{ name: field, reason: name }]) },
    ]);
    await button(page, "Activer").click();
    await expect(main(page).getByText(words)).toBeVisible();
    if (name === "alreadyActive") {
      await main(page).getByRole("link", { name: "Voir mes commandes récurrentes" }).click();
      await expect(page).toHaveURL(new RegExp(LIST));
    }
  });
}

test("CMD-11 R205 R202: a changed price is shown again, and a lost yes keeps its key", async ({
  page,
}) => {
  const api = await recurringApi(page, { list: [waitingOne()] });
  await page.goto(`/fr${LIST}`);
  await button(page, "Voir le prix du jour").click();
  await expect(total(page)).toContainText("12,750 TND");
  api.state.next.set(YES, [
    { status: 422, body: apiError(422, [{ name: "quote_id", reason: "quoteChanged" }]) },
  ]);
  api.state.quote = { total: 13_100 };
  await button(page, "Commander à ce prix").click();
  await expect(total(page)).toContainText("13,100 TND");
  await expect(button(page, "Accepter le nouveau prix")).toBeVisible();
  expect(api.calls(YES)).toHaveLength(1);

  await button(page, "Accepter le nouveau prix").click();
  api.state.next.set(YES, ["cut"]);
  await button(page, "Commander à ce prix").click();
  await expect(main(page).getByText("La commande est peut-être déjà enregistrée.")).toBeVisible();
  await button(page, "Réessayer").click();
  await expect(main(page).getByText("Commande passée.")).toBeVisible();
  const [, lost, retried] = api.calls(YES);
  expect(retried!.idempotencyKey).toBe(lost!.idempotencyKey);
  expect(retried!.body).toEqual(lost!.body);
  expect(retried!.body).toMatchObject({ accepted_total_millimes: 13_100 });
});

test("CMD-11: a waiting day is skipped", async ({ page }) => {
  const api = await recurringApi(page, { list: [waitingOne("accountSuspended")] });
  await page.goto(`/fr${LIST}`);
  await expect(waiting(page)).toContainText("Votre compte est suspendu.");
  await button(page, "Ne pas commander ce jour").click();
  await expect(main(page).getByText("Enlèvement sauté.")).toBeVisible();
  await expect(waiting(page)).toHaveCount(0);
  expect(api.calls(`POST ${ONE}/days/2026-11-04/skip`)).toHaveLength(1);
});

test("CMD-11: a day whose content cannot be sent offers no price", async ({ page }) => {
  await recurringApi(page, { list: [waitingOne("unavailable")] });
  await page.goto(`/fr${LIST}`);
  await expect(waiting(page)).toContainText("n'a plus toutes ses informations");
  await expect(button(page, "Voir le prix du jour")).toHaveCount(0);
  await expect(button(page, "Ne pas commander ce jour")).toBeVisible();
});

test("CMD-11: skip the next pickup, then stop after a question", async ({ page }) => {
  const api = await recurringApi(page, { list: [recurringOf()] });
  await page.goto(`/fr${LIST}`);
  await button(page, "Sauter le prochain enlèvement").click();
  await expect(main(page).getByText("Enlèvement sauté.")).toBeVisible();
  expect(api.calls(`POST ${ONE}/days/2026-11-09/skip`)).toHaveLength(1);
  await button(page, "Arrêter").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Les commandes déjà passées restent.");
  await dialog.getByRole("button", { name: "Annuler" }).click();
  expect(api.calls(`POST ${ONE}/stop`)).toHaveLength(0);
  await button(page, "Arrêter").click();
  await dialog.getByRole("button", { name: "Arrêter" }).click();
  await expect(main(page).getByText("Arrêtée", { exact: true })).toBeVisible();
  await expect(button(page, "Arrêter")).toHaveCount(0);
  expect(api.calls(`POST ${ONE}/stop`)).toHaveLength(1);
});

test("CMD-11: the home of the client space tells of a waiting day", async ({ page }) => {
  await recurringApi(page, { list: [waitingOne()] });
  await page.goto("/fr/compte");
  await expect(main(page).getByText("Une commande récurrente attend votre réponse.")).toBeVisible();
  await main(page).getByRole("link", { name: "Répondre" }).click();
  await expect(waiting(page)).toBeVisible();
});

for (const [space, path] of [
  ["client", "/fr/compte"],
  ["merchant", "/fr/pro"],
] as const) {
  test(`CMD-11: a failed read of the recurring orders leaves the ${space} home standing`, async ({
    page,
  }) => {
    const api = await recurringApi(page, { kind: space === "client" ? "customer" : "merchant" });
    api.state.next.set("GET /v1/recurring-orders", [{ status: 500, body: apiError(500) }]);
    await page.goto(path);
    await expect.poll(() => api.calls("GET /v1/recurring-orders").length).toBeGreaterThan(0);
    await expect(main(page).getByRole("heading").first()).toBeVisible();
    await expect(main(page).getByText("attend votre réponse")).toHaveCount(0);
  });
}

for (const locale of ["fr", "ar", "en"] as const) {
  for (const width of [1440, 360]) {
    test(`CMD-11 ${locale} at ${width} px: the three screens, no overflow, axe`, async ({
      page,
    }) => {
      const api = await recurringApi(page, { kind: "merchant", list: [waitingOne()] });
      api.state.copy = copyOf(COD);
      await page.setViewportSize({ width, height: 900 });
      const check = async (step: string) => {
        expect(await noOverflow(page), `${step}: overflow in px`).toBeLessThanOrEqual(0);
        expect(await axe(page), `${step}: axe violations`).toEqual([]);
      };
      await page.goto(`/${locale}/pro/commandes/recurrentes/nouvelle?commande=${ORDER_NUMBER}`);
      await main(page).getByRole("checkbox").first().check();
      await main(page).getByRole("radio").nth(2).check();
      await expect(total(page)).toBeVisible();
      await check("new");
      await page.goto(`/${locale}/pro/commandes/recurrentes`);
      await expect(waiting(page)).toBeVisible();
      await check("list");
      await waiting(page).getByRole("button").first().click();
      await expect(total(page)).toBeVisible();
      await check("price");
    });
  }
}

import { expect, test, type Page } from "@playwright/test";
import { LOCALES, checkPage, fakeApi, me } from "./helpers";
import { merchantApi } from "./merchant-fixtures";
import { pricingApi } from "./pricing-fixtures";
import { onToday } from "./today";

// ADM8 CMD-04 R207 DR15 DR34 (A25 "Frais et majorations"), against a stateful fake /v1.

type Role = Parameters<typeof me>[0] & string;

async function signIn(page: Page, api: ReturnType<typeof pricingApi>, role: Role) {
  api.state.actor = `acc-${role}`;
  await onToday(page);
  return fakeApi(page, { me: me(role), handlers: [api.handler, merchantApi().handler] });
}
const card = (page: Page, code: string) => page.locator(`main [data-surcharge="${code}"]`);

test("R207: a missing value blocks switching on; rain switches on and off", async ({ page }) => {
  const api = pricingApi();
  const fake = await signIn(page, api, "operations");
  await page.goto("/fr/contrats?onglet=majorations");
  await expect(card(page, "demand")).toContainText("[PRIX]");
  await expect(card(page, "demand")).toContainText("[PLAFOND]");
  await expect(card(page, "night")).toContainText("[HEURE]");
  for (const name of ["Forte demande", "Nuit"]) {
    await expect(page.getByRole("button", { name: `Activer : ${name}` })).toBeDisabled();
  }
  await expect(card(page, "demand")).toContainText("Activation impossible");
  await expect(page.getByRole("button", { name: /Demander un changement/ })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Voir les demandes" })).toHaveCount(0);

  await page.getByRole("button", { name: "Activer : Pluie" }).click();
  const on = page.getByRole("dialog", { name: "Activer : Pluie" });
  await expect(on).toContainText("dès maintenant");
  await on.getByRole("button", { name: "Activer" }).click();
  await expect(on).toBeHidden();
  await expect(card(page, "rain")).toContainText("Activée");
  await page.getByRole("button", { name: "Désactiver : Pluie" }).click();
  const off = page.getByRole("dialog", { name: "Désactiver : Pluie" });
  await expect(off.getByRole("button", { name: "Désactiver" })).toHaveClass(/border-danger/);
  await off.getByRole("button", { name: "Désactiver" }).click();
  await expect(card(page, "rain")).toContainText("Désactivée");
  expect(fake.calls.filter((c) => c.method === "PATCH").map((c) => [c.path, c.body])).toEqual([
    ["/v1/surcharges/rain", { active: true }],
    ["/v1/surcharges/rain", { active: false }],
  ]);
  expect(fake.unexpected).toEqual([]);
});

test("DR34 CC3 R207: admin asks for a value, nothing changes before approval", async ({ page }) => {
  const api = pricingApi();
  const fake = await signIn(page, api, "admin");
  await page.goto("/fr/contrats?onglet=majorations");
  await page.getByRole("button", { name: "Demander un changement : Fin de la nuit" }).click();
  const dialog = page.getByRole("dialog", { name: "Demander un changement" });
  await expect(dialog).toContainText("Entre 0 et 23.");
  await dialog.getByRole("textbox", { name: "Nouvelle valeur (heure, de 0 à 23)" }).fill("6");
  await dialog.getByRole("button", { name: "Envoyer la demande" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("Demande envoyée.")).toBeVisible();
  await expect(card(page, "night")).toContainText("[HEURE]");
  expect(fake.calls.find((c) => c.method === "POST")!.body).toEqual({
    setting: "night_end_hour",
    value: 6,
  });
  await expect(page.getByRole("link", { name: "Voir les demandes" })).toHaveAttribute(
    "href",
    "/fr/parametres?onglet=demandes",
  );
  expect(fake.unexpected).toEqual([]);
});

for (const [locale, send, required] of [
  [LOCALES[1], "إرسال الطلب", "أدخل قيمة."],
  [LOCALES[2], "Send the request", "Enter a value."],
] as const) {
  test(`DR34 the request dialog of a surcharge at 360 px in ${locale.code}: no horizontal scroll, axe`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await signIn(page, pricingApi(), "admin");
    await page.goto(`/${locale.code}/contrats?onglet=majorations`);
    await page.locator('main [data-surcharge="rain"]').getByRole("button").first().click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.getByRole("button", { name: send }).click();
    await expect(page.getByText(required)).toBeVisible();
    await checkPage(page, locale);
  });
}

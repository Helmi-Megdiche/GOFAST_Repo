import { expect, test, type Page } from "@playwright/test";
import { FIXTURE_MISSIONS } from "../src/lib/data/fixtures/missions";
import { LOCALES, checkScreen, goOnDuty, putMissions, signIn, text } from "./helpers";

const fixture = (id: string) => {
  const found = FIXTURE_MISSIONS.find((m) => m.id === id);
  if (!found) throw new Error(`fixture missing: ${id}`);
  return found;
};
// AL06 (pickup, the sender) and AL09 (delivery, the recipient) offer the call in the mock; mis-3 does not.
const PICKUP = fixture("mis-1");
const DELIVERY = fixture("mis-2");
const SILENT = fixture("mis-3");

async function open(page: Page, locale: (typeof LOCALES)[number]["code"], id: string) {
  await signIn(page, locale);
  await putMissions(page, { [id]: fixture(id) });
  await goOnDuty(page, locale);
  await page.goto(`/${locale}/missions/${id}`);
}

for (const locale of LOCALES) {
  const t = text(locale.code).call;

  test.describe(`SUI-08 the masked call (${locale.code})`, () => {
    for (const [screen, mission, title] of [
      ["AL06", PICKUP, t.senderTitle],
      ["AL09", DELIVERY, t.recipientTitle],
    ] as const) {
      test(`SUI-08 ${screen} asks, confirms and says the phone will ring; no number`, async ({
        page,
      }) => {
        await open(page, locale.code, mission.id);
        const button = page.getByRole("button", { name: t.button, exact: true });
        await button.click();
        const dialog = page.getByRole("dialog", { name: title });
        await expect(dialog).toContainText(t.body);
        await expect(dialog).toContainText(t.private);
        await expect(dialog.getByRole("button", { name: t.cancel })).toBeFocused();
        await checkScreen(page, locale, `call-dialog-${screen}`);
        await dialog.getByRole("button", { name: t.confirm }).click();
        await expect(dialog).toBeHidden();
        await expect(page.getByRole("status").filter({ hasText: t.ringing })).toBeVisible();
        expect(await page.locator("body").innerText()).not.toMatch(/\+216/);
        await checkScreen(page, locale, `call-ringing-${screen}`);
      });
    }

    test("SUI-08 without a network the button is off, and a line says why", async ({
      page,
      context,
    }) => {
      await open(page, locale.code, DELIVERY.id);
      const button = page.getByRole("button", { name: t.button, exact: true });
      await expect(button).toBeEnabled();
      await context.setOffline(true);
      await expect(button).toBeDisabled();
      await expect(button).toHaveAccessibleDescription(t.offline);
      await expect(page.getByText(t.ringing)).toHaveCount(0);
      await checkScreen(page, locale, "call-offline");
      await context.setOffline(false);
      await expect(button).toBeEnabled();
    });

    test("SUI-08 a mission with no call offered shows nothing of it", async ({ page }) => {
      await open(page, locale.code, SILENT.id);
      await expect(page.getByRole("heading", { level: 2 }).first()).toBeVisible();
      await expect(page.getByRole("button", { name: t.button, exact: true })).toHaveCount(0);
      await expect(page.getByText(t.offline)).toHaveCount(0);
    });
  });
}

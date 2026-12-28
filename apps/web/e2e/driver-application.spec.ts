import type { Page } from "@playwright/test";
import { axe, noOverflow, openForm, shot, VIEWPORTS } from "./helpers";
import { expect, test } from "./texts";

// FE-05, W08-Livreur on the mock build. The API flow is in driver-application-api.spec.ts.

const COPY = {
  fr: {
    submit: "Envoyer ma candidature",
    sent: "Candidature envoyée.",
    required: "Ajoutez ce document.",
    robot: "Je ne suis pas un robot",
    verified: "Vérification réussie.",
    vehicles: ["Scooter", "Moto", "Voiture", "Utilitaire léger"],
    vehicleLabel: "Véhicule",
    requiredWord: "obligatoire",
  },
  ar: {
    submit: "إرسال ترشحي",
    sent: "تم إرسال الترشح.",
    required: "أضف هذه الوثيقة.",
    robot: "أنا لست روبوتًا",
    verified: "نجح التحقق.",
    vehicles: ["سكوتر", "دراجة نارية", "سيارة", "مركبة نفعية خفيفة"],
    vehicleLabel: "المركبة",
    requiredWord: "مطلوب",
  },
  en: {
    submit: "Send my application",
    sent: "Application sent.",
    required: "Add this document.",
    robot: "I am not a robot",
    verified: "Check passed.",
    vehicles: ["Scooter", "Motorbike", "Car", "Light van"],
    vehicleLabel: "Vehicle",
    requiredWord: "required",
  },
} as const;

const pdf = { name: "doc.pdf", mimeType: "application/pdf", buffer: Buffer.alloc(1000) };
const cards = (page: Page) => page.locator("main [data-document]");
const submit = (page: Page) => page.locator("main form button[type=submit]");
const nameField = (page: Page) => page.locator('input[autocomplete="name"]');

test("driver: the vehicles are GOFAST's four, in every language, with no placeholder", async ({
  page,
}) => {
  for (const code of ["fr", "en", "ar"] as const) {
    await page.goto(`/${code}/livreur`);
    await expect(
      page.getByLabel(COPY[code].vehicleLabel, { exact: true }).locator("option"),
    ).toHaveText([...COPY[code].vehicles]);
    await expect(page.locator("main")).not.toContainText(/\[(VÉHICULE|VEHICLE|VILLE|CITY)\]/);
  }
});

for (const code of ["fr", "ar", "en"] as const) {
  for (const viewport of VIEWPORTS) {
    test(`driver: fill and submit in ${code} at ${viewport.width}px (FE-05)`, async ({ page }) => {
      const copy = COPY[code];
      await page.setViewportSize(viewport);
      await openForm(page, `/${code}/livreur`);
      await expect(cards(page)).toHaveCount(6);
      // RV-16: the required state is heard, from the accessibility tree, not only seen as a star.
      await expect(page.getByRole("group", { name: copy.requiredWord })).toHaveCount(6);

      await submit(page).click();
      await expect(page.getByText(copy.required)).toHaveCount(6);
      await expect(nameField(page)).toBeFocused();
      expect(await noOverflow(page)).toBeLessThanOrEqual(0);
      expect(await axe(page)).toEqual([]);

      await nameField(page).fill("Test Livreur");
      await page.locator("input[type=tel]").fill("20 000 000");
      await page.getByRole("checkbox", { name: copy.robot }).click();
      await expect(page.getByText(copy.verified)).toBeVisible();
      for (const card of await cards(page).all()) {
        await card.locator("input:not([capture])").setInputFiles(pdf);
      }
      await expect(page.locator('main [data-document][data-state="stored"]')).toHaveCount(6);
      expect(await axe(page)).toEqual([]);
      await shot(page, `livreur-${code}-${viewport.width}-filled`);

      await submit(page).click();
      const confirmation = page.locator('div[tabindex="-1"]', { hasText: copy.sent });
      await expect(confirmation).toBeFocused();
      await expect(confirmation).toHaveCSS("outline-style", "solid");
      await expect(confirmation).toContainText("CL-0731");
      expect(await noOverflow(page)).toBeLessThanOrEqual(0);
      expect(await axe(page)).toEqual([]);
      await shot(page, `livreur-${code}-${viewport.width}-sent`);
      // Nothing of the application stays in the browser or reaches the URL.
      expect(page.url()).toMatch(new RegExp(`/${code}/livreur$`));
      const kept = await page.evaluate(() =>
        JSON.stringify([{ ...localStorage }, { ...sessionStorage }]),
      );
      expect(kept).not.toMatch(/doc\.pdf|Test Livreur|20 000 000|20000000|mock-upload/);
    });
  }
}

test("driver: heading and required text fields (W08)", async ({ page }) => {
  await openForm(page, "/fr/livreur");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "Livrez avec Apex Express Delivery.",
  );
  await expect(page.locator("main")).not.toContainText("gains visibles");
  await submit(page).click();
  await expect(page.getByText("Ce champ est obligatoire.")).toHaveCount(2);
  await expect(nameField(page)).toBeFocused();
});

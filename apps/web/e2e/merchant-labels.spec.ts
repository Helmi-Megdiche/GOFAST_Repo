import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import { LOCALES, VIEWPORTS, axe, checkPage, noOverflow, openForm, shot } from "./helpers";
import { expect, test } from "./texts";

/** MER8 (PRO-06): P09 on the mock data layer. Fixture accounts and fake data. */

const PASSWORD = "fastgo-demo-2026";
const MERCHANT = "+216 71 000 001";
const NEW_MERCHANT = "+216 71 000 002"; // no order

const AR = {
  print: "طباعة 12 ملصقًا",
  none: "طباعة الملصقات",
  all: "تحديد الكل",
  clear: "إلغاء تحديد الكل",
  open: "فتح ملف PDF",
  empty: "لا توجد طرود تحتاج إلى ملصق",
  format: "المقاس",
  thermal: "طابعة حرارية \u2066100 × 150\u2069 مم",
  hint: /نافذة الطباعة.*100\s×\s150/,
};
const FR = {
  print: "Imprimer 12 étiquettes",
  none: "Imprimer les étiquettes",
  all: "Tout sélectionner",
  clear: "Tout désélectionner",
  open: "Ouvrir le PDF",
  empty: "Aucun colis à étiqueter",
  format: "Format",
  thermal: "Thermique 100 × 150 mm",
  hint: /papier 100\s×\s150\smm et l.échelle 100\s%/,
};
const EN: typeof FR = {
  print: "Print 12 labels",
  none: "Print labels",
  all: "Select all",
  clear: "Clear selection",
  open: "Open the PDF",
  empty: "No parcel to label",
  format: "Format",
  thermal: "Thermal 100 × 150 mm",
  hint: /choose 100\s×\s150\smm paper and 100% scale/,
};

async function signInAs(page: Page, phone: string) {
  await openForm(page, "/fr/connexion");
  await page.locator('main input[name="identifier"]').fill(phone);
  await page.locator('main input[name="password"]').fill(PASSWORD);
  await page.locator('main button[type="submit"]').last().click();
  await expect(page).not.toHaveURL(/\/connexion/);
}

const main = (page: Page) => page.locator("main");
const boxes = (page: Page) => main(page).getByRole("checkbox");

const TEXTS = { fr: FR, ar: AR, en: EN };

for (const locale of [...LOCALES, { code: "en", dir: "ltr" } as const]) {
  const t = TEXTS[locale.code];
  for (const viewport of VIEWPORTS) {
    const at = `${locale.code} ${viewport.width}px`;
    test(`PRO-06: list, selection and print, ${at}`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await signInAs(page, MERCHANT);
      await page.goto(`/${locale.code}/pro/etiquettes`);
      await expect(boxes(page)).toHaveCount(4);
      for (const box of await boxes(page).all()) await expect(box).toBeChecked();
      await expect(main(page).getByRole("img", { name: /FG-5C3C-0005-1/ })).toBeVisible();
      await expect(main(page).getByText("+216 50 ••• 000")).toBeVisible();
      await checkPage(page, locale, `P09-Etiquettes-${locale.code}-${viewport.width}`);

      const format = main(page).getByRole("combobox", { name: t.format });
      await expect(format).toHaveValue("a6");
      await expect(format.locator("option")).toHaveText(["A6 (PDF)", t.thermal]);
      await expect(main(page).getByText(t.hint)).toHaveCount(0);
      await format.selectOption("thermal");
      await expect(main(page).locator("p", { hasText: t.hint })).toBeVisible();
      await expect(format).toHaveAccessibleDescription(t.hint);
      expect(await noOverflow(page)).toBeLessThanOrEqual(0);
      expect(await axe(page), "axe, thermal").toEqual([]);
      await shot(page, `P09-Etiquettes-thermal-${locale.code}-${viewport.width}`);

      await main(page).getByRole("button", { name: t.clear }).click();
      for (const box of await boxes(page).all()) await expect(box).not.toBeChecked();
      await expect(main(page).getByRole("button", { name: t.none })).toBeDisabled();
      await boxes(page).nth(0).check();
      await expect(main(page).getByRole("button", { name: /4/ })).toBeEnabled();
      await main(page).getByRole("button", { name: t.all }).click();

      await main(page).getByRole("button", { name: t.print }).click();
      const link = main(page).getByRole("link", { name: t.open });
      await expect(link).toBeFocused();
      await expect(link).toHaveAttribute("href", /^blob:/);
      const download = page.waitForEvent("download");
      await link.click();
      expect((await download).suggestedFilename()).toBe("labels.pdf");
      expect(await noOverflow(page)).toBeLessThanOrEqual(0);
      expect(await axe(page), "axe, file ready").toEqual([]);
      // A change of the choice takes the old file away.
      await boxes(page).nth(1).uncheck();
      await expect(link).toHaveCount(0);
    });

    test(`PRO-06: nothing to label, ${at}`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await signInAs(page, NEW_MERCHANT);
      await page.goto(`/${locale.code}/pro/etiquettes`);
      await expect(main(page).getByRole("heading", { name: t.empty })).toBeVisible();
      await expect(main(page).locator(`a[href="/${locale.code}/commander"]`)).toBeVisible();
      expect(await noOverflow(page)).toBeLessThanOrEqual(0);
      expect(await axe(page), "axe, empty").toEqual([]);
    });
  }
}

test("PRO-06: a cut gives a retry; parcels picked up meanwhile reload the list", async ({
  page,
}) => {
  await signInAs(page, MERCHANT);
  await page.goto("/fr/pro/etiquettes");
  await expect(boxes(page)).toHaveCount(4);
  await page.evaluate(() => localStorage.setItem("fg.mock.failNext:printLabels", "true"));
  await main(page).getByRole("button", { name: FR.print }).click();
  const alert = main(page).getByRole("alert");
  await expect(alert).toContainText("Impossible de préparer le PDF");
  await expect(alert.locator("..")).toBeFocused();
  await alert.getByRole("button", { name: "Réessayer" }).click();
  await expect(page.locator("body")).not.toBeFocused();
  await expect(main(page).getByRole("link", { name: FR.open })).toBeVisible();

  // The driver takes every parcel while the page is open.
  await page.evaluate(() => {
    const rows = JSON.parse(localStorage.getItem("fg.mock.parcels")!) as Record<
      string,
      { status: string }
    >;
    for (const row of Object.values(rows)) if (row.status === "to_collect") row.status = "taken";
    localStorage.setItem("fg.mock.parcels", JSON.stringify(rows));
  });
  await main(page).getByRole("button", { name: FR.print }).click();
  await expect(main(page).getByText("Ces colis ont déjà été enlevés.")).toBeVisible();
  await expect(main(page).getByRole("heading", { name: FR.empty })).toBeVisible();
});

test("PRO-06: the thermal file is 100 × 150 mm and the choice stays on this device", async ({
  page,
}) => {
  await signInAs(page, MERCHANT);
  await page.goto("/fr/pro/etiquettes");
  const format = main(page).getByRole("combobox", { name: FR.format });
  const print = main(page).getByRole("button", { name: FR.print });
  const link = main(page).getByRole("link", { name: FR.open });
  const mediaBox = async () => {
    const download = page.waitForEvent("download");
    await link.click();
    const pdf = await readFile(await (await download).path(), "latin1");
    return /\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/.exec(pdf)!.slice(1).map(Number);
  };
  const millimetres = (points: number) => Math.round((points / 72) * 25.4);

  await format.selectOption("thermal");
  await print.click();
  expect((await mediaBox()).map(millimetres)).toEqual([100, 150]);

  // A file of the other size is never left on screen.
  await format.selectOption("a6");
  await expect(link).toHaveCount(0);
  await print.click();
  expect((await mediaBox()).map(millimetres)).toEqual([105, 148]);
  await format.selectOption("thermal");
  await expect(link).toHaveCount(0);

  await page.reload();
  await expect(format).toHaveValue("thermal");
  await format.selectOption("a6");
  await page.reload();
  await expect(format).toHaveValue("a6");
});

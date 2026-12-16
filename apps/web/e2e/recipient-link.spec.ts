import { expect, test } from "@playwright/test";
import { axe, LOCALES, noOverflow, shot } from "./helpers";

// SUI-02 (R406, T11): the recipient's personal link, on the mock. The fixture token is of the mock order FG-7K4M-2QXP (in transit, code 4827).
const TOKEN = "Fx7kM2qPzR9tLw3NvB8cYa";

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
      // SUI-03 is not built: no share-position and no "I will not be there"
      await expect(main.getByRole("button")).toHaveCount(0);
      await expect(page.locator("html")).toHaveAttribute("dir", locale.dir);
      await expect(page.locator("h1")).toHaveCount(1);
      expect(await noOverflow(page)).toBeLessThanOrEqual(0);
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

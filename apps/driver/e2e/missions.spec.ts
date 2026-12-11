import { expect, test } from "@playwright/test";
import { FIXTURE_MISSIONS } from "../src/lib/data/fixtures/missions";
import { LOCALES, SAMI, checkScreen, fill, goOnDuty, putMissions, signIn, text } from "./helpers";

/** Hrefs written out here on purpose: a test that built them with the app's own helper would agree with any bug in it. */
const ROUTES = {
  "FG-7K4M-2QXP": {
    google: "https://www.google.com/maps/dir/?api=1&destination=36.800800,10.180000",
    waze: "https://waze.com/ul?ll=36.800800,10.180000&navigate=yes",
  },
  "FG-3H9D-8WLN": {
    google: "https://www.google.com/maps/dir/?api=1&destination=36.806500,10.181500",
    waze: "https://waze.com/ul?ll=36.806500,10.181500&navigate=yes",
  },
  "FG-5R2T-6BVC": {
    google: "https://www.google.com/maps/dir/?api=1&destination=36.832000,10.240000",
    waze: "https://waze.com/ul?ll=36.832000,10.240000&navigate=yes",
  },
};

for (const locale of LOCALES) {
  const t = text(locale.code);

  test.describe(`LIV-04 AL04 missions list (${locale.code})`, () => {
    test("the En cours card and Ensuite (2), axe, lang, dir, no horizontal scroll", async ({
      page,
    }) => {
      await signIn(page, locale.code);
      await goOnDuty(page, locale.code);

      const current = page.getByRole("article");
      await expect(current).toHaveCount(1);
      await expect(current.getByRole("heading", { level: 2 })).toHaveText("Boutique Yasmine");
      await expect(current).toContainText(t.missions.current);
      await expect(current).toContainText("FG-7K4M-2QXP");
      await expect(current).toContainText(t.missions.stepPickup);
      await expect(current).toContainText("Avenue Habib Bourguiba");
      // cash with the shared money helper (48,500 TND, never a float)
      await expect(current).toContainText(/48[.,]500[\s\u00a0]TND/);
      // the window comes from the shared date helper, in Africa/Tunis (12:00 UTC is 13:00 in Tunis)
      await expect(current).toContainText(/\b13(:|\u00a0h\u00a0)00/);
      // LTR islands
      await expect(current.locator('bdi[dir="ltr"]', { hasText: "FG-7K4M-2QXP" })).toHaveCount(1);

      const next = page.getByRole("region");
      await expect(next.getByRole("heading", { level: 2 })).toHaveText(
        fill(t.missions.nextTitle, { count: "2" }),
      );
      await expect(next.getByRole("listitem")).toHaveCount(2);
      await expect(next.getByRole("listitem").nth(0)).toContainText("Amel B.");
      await expect(next.getByRole("listitem").nth(0)).toContainText(
        fill(t.missions.itemNoCash, { name: "Amel B." }),
      );
      await expect(next.getByRole("listitem").nth(1)).toContainText("Karim S.");

      // no distance (location is D6)
      await expect(page.getByText(/km/)).toHaveCount(0);
      await checkScreen(page, locale, "al04");
    });

    test("every mission has the Google Maps and Waze links: exact hrefs, coordinates only, new tab, noopener noreferrer", async ({
      page,
    }) => {
      await signIn(page, locale.code);
      await goOnDuty(page, locale.code);
      const google = page.getByRole("link", { name: new RegExp(t.missions.routeGoogle) });
      const waze = page.getByRole("link", { name: new RegExp(t.missions.routeWaze) });
      await expect(google).toHaveCount(3);
      await expect(waze).toHaveCount(3);

      const expected = Object.values(ROUTES);
      expect(await google.evaluateAll((els) => els.map((e) => e.getAttribute("href")))).toEqual(
        expected.map((r) => r.google),
      );
      expect(await waze.evaluateAll((els) => els.map((e) => e.getAttribute("href")))).toEqual(
        expected.map((r) => r.waze),
      );
      for (const link of [...(await google.all()), ...(await waze.all())]) {
        await expect(link).toHaveAttribute("target", "_blank");
        const rel = (await link.getAttribute("rel")) ?? "";
        expect(rel.split(/\s+/).sort()).toEqual(["noopener", "noreferrer"]);
        const href = (await link.getAttribute("href")) ?? "";
        // nothing of the mission but its coordinates leaves the app
        for (const word of ["Yasmine", "Amel", "Karim", "Habib", "Khaldoun", "Lac", "FG-"])
          expect(href).not.toContain(word);
      }
    });

    test("empty state on duty: a clear message, no card, no named region left behind (RV-42)", async ({
      page,
    }) => {
      await signIn(page, locale.code);
      await putMissions(page, {});
      await goOnDuty(page, locale.code);
      await expect(page.getByRole("heading", { level: 2 })).toHaveText(t.missions.emptyTitle);
      await expect(page.getByText(t.missions.emptyBody)).toBeVisible();
      await expect(page.getByRole("article")).toHaveCount(0);
      await expect(page.getByRole("region")).toHaveCount(0);
      await checkScreen(page, locale, "al04-empty");
    });

    test("a mission without coordinates has no navigation button and says so", async ({ page }) => {
      await signIn(page, locale.code);
      const base = FIXTURE_MISSIONS[0];
      if (!base) throw new Error("fixture missing");
      const blank = (stop: typeof base.pickup) => ({ ...stop, latitude: null, longitude: null });
      await putMissions(page, {
        solo: { ...base, id: "solo", pickup: blank(base.pickup), delivery: blank(base.delivery) },
      });
      await goOnDuty(page, locale.code);
      await expect(page.getByRole("article")).toHaveCount(1);
      await expect(page.getByText(t.missions.noCoords)).toBeVisible();
      await expect(
        page.getByRole("link", { name: new RegExp(t.missions.routeGoogle) }),
      ).toHaveCount(0);
      await expect(page.getByRole("link", { name: new RegExp(t.missions.routeWaze) })).toHaveCount(
        0,
      );
    });

    test("off duty it is the AL03 screen: no mission is shown", async ({ page }) => {
      await signIn(page, locale.code);
      await expect(page.getByRole("heading", { level: 2 })).toHaveText(t.home.offTitle);
      await expect(page.getByRole("article")).toHaveCount(0);
      await expect(page.getByText("Boutique Yasmine")).toHaveCount(0);
      await expect(page.getByRole("heading", { level: 1 })).toContainText(SAMI.firstName);
    });
  });
}

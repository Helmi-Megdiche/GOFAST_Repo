import { expect, test } from "@playwright/test";
import { FIXTURE_MISSIONS } from "../src/lib/data/fixtures/missions";
import {
  LOCALES,
  SAMI,
  checkScreen,
  fill,
  goOnDuty,
  putMissions,
  signIn,
  text,
  noChat,
  wholePage,
} from "./helpers";

/** Hrefs written out here on purpose: a test that built them with the app's own helper would agree with any bug in it. */
const ROUTES = {
  google: "https://www.google.com/maps/dir/?api=1&destination=36.800800,10.180000",
  waze: "https://waze.com/ul?ll=36.800800,10.180000&navigate=yes",
};

for (const locale of LOCALES) {
  const t = text(locale.code);

  test.describe(`LIV-04 AL04 missions list (${locale.code})`, () => {
    test("the En cours card and Ensuite (2), axe, lang, dir, no horizontal scroll", async ({
      page,
    }) => {
      await signIn(page, locale.code);
      await noChat(page);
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
        fill(t.missions.itemNoCash, { name: "\u2068Amel B.\u2069" }),
      );
      await expect(next.getByRole("listitem").nth(1)).toContainText("Karim S.");
      // X2: the name keeps its own direction, its last point on its right ("Amel B.", not ".Amel B" in Arabic).
      const [first, point] = await next
        .getByRole("listitem")
        .nth(0)
        .getByText("Amel B.")
        .evaluate((line) => {
          const text = [...line.childNodes].find((node) => node.textContent?.includes("Amel B."))!;
          const at = text.textContent!.indexOf("Amel B.");
          return [at, at + 6].map((start) => {
            const range = document.createRange();
            range.setStart(text, start);
            range.setEnd(text, start + 1);
            return range.getBoundingClientRect().left;
          });
        });
      expect(point).toBeGreaterThan(first!);

      // no distance (location is D6)
      await expect(page.getByText(/km/)).toHaveCount(0);
      await wholePage(page);
      await checkScreen(page, locale, "al04");
    });

    test("DR3 LIV-04 one Naviguer: the first tap asks Google Maps or Waze, the choice is kept, coordinates only leave the app", async ({
      page,
      context,
    }) => {
      // The two map sites, answered here: the test needs no network and sees what was asked.
      const asked: string[] = [];
      await context.route(/google\.com|waze\.com/, (route) => {
        asked.push(route.request().url());
        return route.fulfill({ contentType: "text/html", body: "map" });
      });
      await signIn(page, locale.code);
      await goOnDuty(page, locale.code);
      const route = page.getByRole("article").getByRole("group", { name: t.missions.route });
      const ask = route.getByRole("button", { name: t.missions.navigate });
      const google = route.getByRole("link", { name: new RegExp(t.missions.routeGoogle) });
      const waze = route.getByRole("link", { name: new RegExp(t.missions.routeWaze) });
      await expect(google).toHaveCount(0);
      await ask.click();
      await expect(google).toHaveAttribute("href", ROUTES.google);
      await expect(waze).toHaveAttribute("href", ROUTES.waze);
      await wholePage(page);
      await checkScreen(page, locale, "al04-map-choice");
      for (const link of [google, waze]) {
        await expect(link).toHaveAttribute("target", "_blank");
        const rel = (await link.getAttribute("rel")) ?? "";
        expect(rel.split(/\s+/).sort()).toEqual(["noopener", "noreferrer"]);
      }

      const opened = context.waitForEvent("page");
      await waze.dblclick();
      await (await opened).close();
      // A double tap opens the map once.
      expect(asked).toEqual([ROUTES.waze]);
      // One button now, with the focus, and it opens Waze; the choice holds after a reload.
      await expect(ask).toHaveCount(0);
      await expect(google).toHaveCount(0);
      await expect(waze).toHaveText(t.missions.navigate);
      await expect(waze).toBeFocused();
      await page.reload();
      await expect(waze).toHaveAttribute("href", ROUTES.waze);
      await expect(waze).toHaveText(t.missions.navigate);

      // The small button beside it changes the app.
      await route.getByRole("button", { name: t.missions.chooseMap }).click();
      const again = context.waitForEvent("page");
      await google.click();
      await (await again).close();
      await expect(google).toHaveText(t.missions.navigate);
      await expect(waze).toHaveCount(0);
    });

    test("DR3 the whole card opens the mission, in the list too, and Naviguer does not", async ({
      page,
    }) => {
      await signIn(page, locale.code);
      await noChat(page);
      await goOnDuty(page, locale.code);
      const card = page.getByRole("article");
      await card.getByRole("button", { name: t.missions.navigate }).click();
      await expect(page).toHaveURL(/\/missions$/);
      // On the words of the step, away from the title.
      const step = (await card.getByText(t.missions.stepPickup).boundingBox())!;
      await page.mouse.click(step.x + step.width / 2, step.y + step.height / 2);
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions/mis-1$`));
      await page.goBack();
      // The end of the row, where the arrow is.
      const row = page.getByRole("listitem").first();
      const box = (await row.boundingBox())!;
      await row.click({
        position: { x: locale.code === "ar" ? 20 : box.width - 20, y: box.height / 2 },
      });
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions/mis-2$`));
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
      await expect(page.getByRole("group", { name: t.missions.route })).toHaveCount(0);
    });

    test("LIV-10 #622 without network: a calm band over the missions, no red box, gone when it is back", async ({
      page,
    }) => {
      await signIn(page, locale.code);
      await noChat(page);
      await goOnDuty(page, locale.code);
      await expect(page.getByRole("article")).toHaveCount(1);
      const band = page.getByRole("status").filter({ hasText: t.offline.offlineTitle });

      await page.context().setOffline(true);
      await expect(band).toContainText(t.offline.canContinue);
      await expect(page.getByRole("article")).toHaveCount(1);
      await expect(page.getByText(t.genericError)).toHaveCount(0);
      await wholePage(page);
      await checkScreen(page, locale, "al04-offline");

      await page.context().setOffline(false);
      await expect(band).toHaveCount(0);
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

for (const locale of LOCALES) {
  test(`BO-15 A07 the missions of a round are shown in its order, with their place (${locale.code})`, async ({
    page,
  }) => {
    const t = text(locale.code);
    await signIn(page, locale.code);
    // The last fixture offered becomes stop 1 of a round, the first one stop 3; the middle one stays outside.
    const rows = Object.fromEntries(
      FIXTURE_MISSIONS.filter((m) => m.driverId === "drv-sami").map((m) => [m.id, m]),
    );
    const round = (position: number) => ({ roundId: "r1", name: "Lac", position, stopCount: 8 });
    await putMissions(page, {
      ...rows,
      "mis-3": { ...rows["mis-3"], round: round(1) },
      "mis-1": { ...rows["mis-1"], round: round(3) },
    });
    await goOnDuty(page, locale.code);
    const current = page.getByRole("article");
    await expect(current).toContainText("Karim S.");
    await expect(current).toContainText(
      fill(t.missions.roundStop, { position: "1", total: "8", name: "Lac" }),
    );
    const next = page.getByRole("region").getByRole("listitem");
    await expect(next.nth(0)).toContainText(
      fill(t.missions.roundStop, { position: "3", total: "8", name: "Lac" }),
    );
    await expect(next.nth(1)).toContainText("Amel B.");
    // Tall enough for the whole list: axe counts a link scrolled under the tab bar as a target too small.
    await page.setViewportSize({ width: page.viewportSize()!.width, height: 1400 });
    await checkScreen(page, locale, "al04-round");
  });
}

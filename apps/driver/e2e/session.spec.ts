import { expect, test } from "@playwright/test";
import { SAMI, fill, goOnDuty, knowDevice, putMissions, signIn, text } from "./helpers";

const t = text("fr");

test.describe("LIV-02 duty switch", () => {
  test("off by default, on, kept after a reload, and off again", async ({ page }) => {
    await signIn(page, "fr");
    // going off duty is refused during an accepted or arrived mission (the fixtures hold some): start with none
    await putMissions(page, {});
    await expect(page.getByRole("heading", { level: 2 })).toHaveText(t.home.offTitle);
    await expect(page.getByText(t.home.offBody)).toBeVisible();

    await page.getByRole("button", { name: t.home.goOn }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.missions.header);
    // on duty the off-duty line about sharing the position is gone
    await expect(page.getByText(t.home.offBody)).toHaveCount(0);

    await page.reload();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.missions.header);

    await page.getByRole("button", { name: t.home.goOff }).click();
    await expect(page.getByRole("heading", { level: 2 })).toHaveText(t.home.offTitle);
    await page.reload();
    await expect(page.getByRole("heading", { level: 2 })).toHaveText(t.home.offTitle);
  });

  test("going off duty is refused during an accepted mission: the alert shows and the duty stays on", async ({
    page,
  }) => {
    await signIn(page, "fr");
    await goOnDuty(page, "fr");
    // the fixture driver has accepted missions
    await page.getByRole("button", { name: t.home.goOff }).click();
    await expect(page.getByText(t.home.activeMission)).toBeVisible();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.missions.header);
    await expect(page.getByRole("button", { name: t.home.goOff })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.missions.header);
  });

  test("LIV-02 T13 the app reads the position only on duty: never off duty, once on duty", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      (window as unknown as { __geoCalls: number }).__geoCalls = 0;
      const geo = navigator.geolocation;
      for (const method of ["getCurrentPosition", "watchPosition"] as const) {
        geo[method] = () => {
          (window as unknown as { __geoCalls: number }).__geoCalls += 1;
          return 0;
        };
      }
    });
    const calls = () =>
      page.evaluate(() => (window as unknown as { __geoCalls: number }).__geoCalls);
    await signIn(page, "fr");
    await putMissions(page, {});
    await expect(page.getByRole("button", { name: t.home.goOn })).toBeVisible();
    expect(await calls()).toBe(0);
    await page.getByRole("button", { name: t.home.goOn }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.missions.header);
    await expect.poll(calls).toBe(1);
    await page.getByRole("button", { name: t.home.goOff }).click();
    await expect(page.getByRole("button", { name: t.home.goOn })).toBeVisible();
  });

  test("a failed write shows an error and the screen stays off duty", async ({ page }) => {
    await signIn(page, "fr");
    await page.evaluate(() => {
      Storage.prototype.setItem = () => {
        throw new Error("full");
      };
    });
    await page.getByRole("button", { name: t.home.goOn }).click();
    await expect(page.getByRole("alert")).toHaveText(t.genericError);
    await expect(page.getByRole("heading", { level: 2 })).toHaveText(t.home.offTitle);
  });
});

test.describe("LIV-01 language (AL22)", () => {
  test("the choice is saved, switches the route and survives a reload, in RTL", async ({
    page,
  }) => {
    await signIn(page, "fr");
    await page.getByRole("navigation").getByRole("link", { name: t.tabs.profile }).click();
    await expect(page.getByRole("link", { name: t.language.title })).toContainText(
      t.language.options.fr,
    );
    await page.getByRole("link", { name: t.language.title }).click();
    await expect(page).toHaveURL(/\/fr\/langue$/);
    await expect(page.getByRole("radio", { name: t.language.options.fr })).toBeChecked();

    // choosing is not saving: nothing changes until Enregistrer
    await page.getByRole("radio", { name: t.language.options.ar }).check();
    await expect(page.locator("html")).toHaveAttribute("lang", "fr");
    await page.getByRole("button", { name: t.language.save }).click();

    const ar = text("ar");
    await expect(page).toHaveURL(/\/ar\/profil$/);
    await expect(page.locator("html")).toHaveAttribute("lang", "ar");
    await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
    await expect(page.getByRole("button", { name: ar.profile.signOut })).toBeVisible();

    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
    await expect(page.getByRole("button", { name: ar.profile.signOut })).toBeVisible();

    // "/" goes to the last chosen language
    await page.goto("/");
    await expect(page).toHaveURL(/\/ar\/missions$/);

    // and back to English, then the back arrow
    await page.getByRole("navigation").getByRole("link", { name: ar.tabs.profile }).click();
    await page.getByRole("link", { name: ar.language.title }).click();
    await page.getByRole("radio", { name: text("en").language.options.en }).check();
    await page.getByRole("button", { name: ar.language.save }).click();
    await expect(page).toHaveURL(/\/en\/profil$/);
    await expect(page.locator("html")).toHaveAttribute("dir", "ltr");
  });

  test("the back arrow returns without saving", async ({ page }) => {
    await signIn(page, "fr");
    await page.getByRole("navigation").getByRole("link", { name: t.tabs.profile }).click();
    await page.getByRole("link", { name: t.language.title }).click();
    await page.getByRole("radio", { name: t.language.options.en }).check();
    await page.getByRole("link", { name: t.language.back }).click();
    await expect(page).toHaveURL(/\/fr\/profil$/);
    await page.goto("/");
    await expect(page).toHaveURL(/\/fr\/missions$/);
  });
});

test.describe("LIV-01 sign-out", () => {
  test("ends the session, keeps the device known, and a protected screen sends back to sign-in", async ({
    page,
  }) => {
    await signIn(page, "fr");
    const deviceId = await page.evaluate(() => localStorage.getItem("fg.driver.deviceId"));
    expect(deviceId).toMatch(/^[0-9a-f-]{36}$/);

    await page.getByRole("navigation").getByRole("link", { name: t.tabs.profile }).click();
    await page.getByRole("button", { name: t.profile.signOut }).click();
    // sign-out goes to sign-in with no ?next= (the guard did not redirect first)
    await expect(page).toHaveURL(/\/fr\/connexion$/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      fill(t.signIn.greeting, { name: SAMI.firstName }),
    );

    expect(await page.evaluate(() => localStorage.getItem("fg.driver.session"))).toBeNull();
    expect(await page.evaluate(() => localStorage.getItem("fg.driver.deviceId"))).toBe(deviceId);

    await page.goto("/fr/missions");
    await expect(page).toHaveURL(`/fr/connexion?next=${encodeURIComponent("/missions")}`);
  });

  test("a sign-out in another tab ends the session here too", async ({ page, context }) => {
    await signIn(page, "fr");
    const other = await context.newPage();
    await other.goto("/fr/profil");
    await other.getByRole("button", { name: t.profile.signOut }).click();
    await expect(other).toHaveURL(/\/fr\/connexion$/);
    await expect(page).toHaveURL(/\/fr\/connexion/);
  });

  test("the first screen on a fresh device is the unknown-device message, not a crash", async ({
    page,
  }) => {
    await page.goto("/fr/missions");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.unknownDevice.title);
    await knowDevice(page, "fr");
  });
});

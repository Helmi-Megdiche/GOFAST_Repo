import type { Page } from "@playwright/test";
import { axe, MORNING, noOverflow, openForm, VIEWPORTS } from "./helpers";
import { expect, test } from "./texts";

// ESP-07 on the mock. FG-5A1D-0008 (customer) was delivered on 2 November 2026; its link is still alive.
const CODE = "FG-5A1D-0008";
const LINK = "Fx7kM2qPzR9tLw3NvB8cE3";

const LANGS = [
  {
    code: "fr",
    question: "Comment s'est passée la livraison ?",
    driver: "Sami a livré votre colis",
    send: "Envoyer",
    thanks: "Merci pour votre note.",
    stars: "4 étoiles",
    outOf: "4 étoiles sur 5",
  },
  {
    code: "ar",
    question: "كيف كان التوصيل؟",
    driver: "تم تسليم طردك عن طريق Sami",
    send: "إرسال",
    thanks: "شكرًا على تقييمك.",
    stars: /^4 نجوم$/,
    outOf: /نجوم من 5/,
  },
  {
    code: "en",
    question: "How did the delivery go?",
    driver: "Sami delivered your parcel",
    send: "Send",
    thanks: "Thank you for your rating.",
    stars: "4 stars",
    outOf: "4 stars out of 5",
  },
] as const;

async function signIn(page: Page) {
  // Inside the 30 days of the fixture delivery.
  await page.clock.setFixedTime(MORNING);
  await openForm(page, "/fr/connexion");
  await page.getByRole("textbox", { name: "Téléphone ou e-mail" }).fill("+216 98 000 001");
  await page.locator('input[name="password"]').fill("fastgo-demo-2026");
  await page.getByRole("button", { name: "Se connecter" }).click();
  await expect(page).not.toHaveURL(/\/connexion/);
}

const checks = async (page: Page) => {
  expect(await noOverflow(page), "horizontal overflow in px").toBeLessThanOrEqual(0);
  expect(await axe(page), "axe violations").toEqual([]);
};

for (const lang of LANGS) {
  for (const viewport of VIEWPORTS) {
    test(`ESP-07 the customer rates once, ${lang.code} at ${viewport.width}px`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await signIn(page);
      await page.goto(`/${lang.code}/compte/commandes/${CODE}`);
      const main = page.locator("main");
      const group = main.getByRole("group", { name: lang.question });
      await expect(group.getByRole("radio")).toHaveCount(5);
      // AC15: who delivered, by first name only.
      await expect(main.getByText(lang.driver, { exact: true })).toBeVisible();
      for (const label of await group.locator("label").all()) {
        const box = (await label.boundingBox())!;
        expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
      }
      await checks(page);
      // A click on the star itself, as a finger does: the radio is visually hidden.
      await group.locator("label").nth(3).click();
      await expect(group.getByRole("radio", { name: lang.stars })).toBeChecked();
      await main.getByRole("button", { name: lang.send, exact: true }).click();
      await expect(main.getByRole("status").filter({ hasText: lang.thanks })).toBeFocused();
      await expect(main.getByText(lang.outOf)).toHaveCount(1);
      await checks(page);

      await page.reload();
      await expect(main.getByText(lang.thanks)).toBeVisible();
      await expect(main.getByText(lang.outOf)).toHaveCount(1);
      await expect(main.getByRole("radio")).toHaveCount(0);
      await expect(main.getByRole("button", { name: lang.send, exact: true })).toHaveCount(0);
      await checks(page);
    });

    test(`ESP-07 the recipient rates once, ${lang.code} at ${viewport.width}px`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await page.goto(`/${lang.code}/d/${LINK}`);
      const main = page.locator("main");
      const group = main.getByRole("group", { name: lang.question });
      await expect(group.getByRole("radio")).toHaveCount(5);
      await expect(main.getByRole("textbox")).toHaveCount(0);
      await checks(page);
      await group.locator("label").nth(3).click();
      await main.getByRole("button", { name: lang.send, exact: true }).click();
      await expect(main.getByRole("status").filter({ hasText: lang.thanks })).toBeFocused();
      await expect(main.getByText(lang.outOf)).toHaveCount(1);
      await checks(page);
      await page.reload();
      await expect(main.getByText(lang.thanks)).toBeVisible();
      await expect(main.getByRole("radio")).toHaveCount(0);
    });
  }
}

test("ESP-07 keyboard only: no star is an error, arrows choose, Enter sends", async ({ page }) => {
  await signIn(page);
  await page.goto(`/fr/compte/commandes/${CODE}`);
  const main = page.locator("main");
  const send = main.getByRole("button", { name: "Envoyer" });
  const first = main.getByRole("radio", { name: "1 étoile", exact: true });
  await send.focus();
  await page.keyboard.press("Enter");
  await expect(main.getByText("Choisissez une note de 1 à 5 étoiles.")).toBeVisible();
  await expect(first).toBeFocused();
  expect(await axe(page), "axe violations").toEqual([]);
  await page.keyboard.press("Space");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await expect(main.getByRole("radio", { name: "3 étoiles" })).toBeChecked();
  await expect(main.getByText("Choisissez une note de 1 à 5 étoiles.")).toHaveCount(0);
  await page.keyboard.press("Tab");
  const fast = main.getByRole("button", { name: "Rapide" });
  await expect(fast).toBeFocused();
  await page.keyboard.press("Space");
  await expect(fast).toHaveAttribute("aria-pressed", "true");
  await send.focus();
  await page.keyboard.press("Enter");
  await expect(
    main.getByRole("status").filter({ hasText: "Merci pour votre note." }),
  ).toBeFocused();
  await expect(main.getByText("3 étoiles sur 5")).toHaveCount(1);
});

test("ESP-07 in Arabic the first star is on the right and the arrows follow", async ({ page }) => {
  await page.goto(`/ar/d/${LINK}`);
  const group = page.getByRole("group", { name: "كيف كان التوصيل؟" });
  const radios = group.getByRole("radio");
  const labels = group.locator("label");
  expect((await labels.first().boundingBox())!.x).toBeGreaterThan(
    (await labels.last().boundingBox())!.x,
  );
  await radios.first().focus();
  await page.keyboard.press("Space");
  await page.keyboard.press("ArrowLeft");
  await expect(radios.nth(1)).toBeChecked();
});

test("ESP-07 a cut connection keeps what was typed", async ({ page }) => {
  await signIn(page);
  await page.goto(`/fr/compte/commandes/${CODE}`);
  const main = page.locator("main");
  await main.locator("fieldset label").nth(1).click();
  await main.getByRole("button", { name: "Retard" }).click();
  await main.getByRole("textbox", { name: "Commentaire (facultatif)" }).fill("Un peu long");
  await page.evaluate(() => localStorage.setItem("fg.mock.failNext:rateOrder", "true"));
  await main.getByRole("button", { name: "Envoyer" }).click();
  await expect(main.getByText("L'envoi a échoué. Réessayez.")).toBeVisible();
  await expect(main.getByRole("textbox")).toHaveValue("Un peu long");
  await expect(main.getByRole("radio", { name: "2 étoiles" })).toBeChecked();
  await main.getByRole("button", { name: "Envoyer" }).click();
  await expect(main.getByText("Merci pour votre note.")).toBeVisible();
});

test("ESP-07 after the recipient rated, the customer sees it is rated, without stars", async ({
  page,
}) => {
  await signIn(page);
  await page.goto(`/fr/d/${LINK}`);
  await page.locator("main fieldset label").nth(4).click();
  await page.getByRole("button", { name: "Envoyer" }).click();
  await expect(page.getByText("Merci pour votre note.")).toBeVisible();
  await page.goto(`/fr/compte/commandes/${CODE}`);
  const main = page.locator("main");
  await expect(main.getByText("Le destinataire a déjà noté cette livraison.")).toBeVisible();
  await expect(main.getByText(/étoiles? sur 5/)).toHaveCount(0);
  await expect(main.getByRole("radio")).toHaveCount(0);
});

test("ESP-07 rated elsewhere while the page is open: both pages say so", async ({
  page,
  context,
}) => {
  await signIn(page);
  await page.goto(`/fr/compte/commandes/${CODE}`);
  await expect(page.getByRole("radio")).toHaveCount(5);
  const other = await context.newPage();
  await other.goto(`/fr/d/${LINK}`);
  await expect(other.getByRole("radio")).toHaveCount(5);
  await page.locator("main fieldset label").nth(2).click();
  await page.getByRole("button", { name: "Envoyer" }).click();
  await expect(page.getByText("Merci pour votre note.")).toBeVisible();
  await other.locator("main fieldset label").nth(4).click();
  await other.getByRole("button", { name: "Envoyer" }).click();
  await expect(other.getByText("Cette livraison a déjà été notée.")).toBeVisible();
  await expect(other.getByRole("radio")).toHaveCount(0);
});

test("ESP-07 the link closes while the page is open: the page says so, not to try again", async ({
  page,
}) => {
  await page.goto(`/fr/d/${LINK}`);
  await page.locator("main fieldset label").nth(2).click();
  await page.evaluate((token) => {
    const key = "fg.mock.recipientLinks";
    const links = JSON.parse(localStorage.getItem(key)!);
    links[token].expiresAt = "2026-01-01T00:00:00.000Z";
    localStorage.setItem(key, JSON.stringify(links));
  }, LINK);
  await page.getByRole("button", { name: "Envoyer" }).click();
  await expect(page.getByText(/Ce lien n'est plus valable/)).toBeVisible();
  await expect(page.getByText("L'envoi a échoué. Réessayez.")).toHaveCount(0);
});

test("ESP-07 after 30 days nothing is asked", async ({ page }) => {
  await signIn(page);
  await page.clock.setFixedTime(new Date("2026-12-10T08:00:00Z"));
  await page.goto(`/fr/compte/commandes/${CODE}`);
  await expect(page.getByRole("heading", { name: "Colis", exact: true })).toBeVisible();
  await expect(page.getByRole("radio")).toHaveCount(0);
  await expect(page.getByText("Comment s'est passée la livraison ?")).toHaveCount(0);
});

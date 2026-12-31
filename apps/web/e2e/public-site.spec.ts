import { mkdirSync } from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";
import { createTranslator } from "next-intl";
import { formatDateParts } from "@fastgo/i18n";
import ar from "@fastgo/i18n/ar";
import en from "@fastgo/i18n/en";
import fr from "@fastgo/i18n/fr";
import { axe, endOrder, ENDED_AT, ENDED_STATES, openBeforeScripts, openForm } from "./helpers";
import { expect, test } from "./texts";

// Screenshots for visual comparison with docs/ui/screenshots (test-results/ is git-ignored).
// The references are 1080 px wide, so every page also gets a 1080 px shot.
const SHOTS = path.join(process.cwd(), "test-results", "shots");

const PAGES = [
  { path: "", ref: "Main" },
  { path: "/services", ref: "W02-Services" },
  { path: "/commercants", ref: "W03-Commercants" },
  { path: "/suivi", ref: "W04-Suivi" },
  { path: "/zones", ref: "W05-Zones" },
  { path: "/aide", ref: "W06-Aide" },
  { path: "/contact", ref: "W07-Contact" },
  { path: "/livreur", ref: "W08-Livreur" },
  { path: "/legal/cgv", ref: "W09-Legal" },
  // ESP-02: no mockup.
  { path: "/fermer-mon-compte", ref: "ESP-02-close-account" },
  // FE-08 landing pages: no mockup of their own.
  { path: "/zones/tunis", ref: "FE-08-city" },
  { path: "/services/express", ref: "FE-08-offer" },
  { path: "/page-inconnue", ref: "W10-Introuvable", status: 404 },
  // The order flow, sign-in and account pages are covered by order-flow.spec.ts, auth.spec.ts and account.spec.ts.
] as const;

const LOCALES = [
  { code: "fr", dir: "ltr" },
  { code: "ar", dir: "rtl" },
] as const;

const VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 360, height: 800 },
] as const;

// For tests that only read server-rendered markup. The default `load` also waits for every JS
// chunk, font and image; on a busy server that is 20+ s of work the test never looks at (GH-92).
const open = (page: Page, url: string) => page.goto(url, { waitUntil: "domcontentloaded" });

const noOverflow = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

const shot = async (page: Page, name: string) => {
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
};

// ── Every page: lang, dir, no horizontal scroll, axe, screenshot ──────────────────────────────
for (const entry of PAGES) {
  for (const locale of LOCALES) {
    for (const viewport of VIEWPORTS) {
      test(`${entry.ref} /${locale.code}${entry.path} at ${viewport.width}px`, async ({ page }) => {
        await page.setViewportSize(viewport);
        const response = await page.goto(`/${locale.code}${entry.path}`);
        expect(response?.status()).toBe("status" in entry ? entry.status : 200);
        await page.evaluate(() => document.fonts.ready);

        const html = page.locator("html");
        await expect(html).toHaveAttribute("lang", locale.code);
        await expect(html).toHaveAttribute("dir", locale.dir);
        await expect(page.locator("h1")).toHaveCount(1);

        expect(await noOverflow(page), "horizontal overflow in px").toBeLessThanOrEqual(0);
        await shot(page, `${entry.ref}-${locale.code}-${viewport.width}`);
        expect(await axe(page), "axe violations").toEqual([]);
      });
    }
  }

  test(`${entry.ref} at 1080px (same width as docs/ui/screenshots)`, async ({ page }) => {
    await page.setViewportSize({ width: 1080, height: 900 });
    await page.goto(`/fr${entry.path}`);
    await page.evaluate(() => document.fonts.ready);
    await shot(page, `${entry.ref}-fr-1080`);
    await page.goto(`/ar${entry.path}`);
    await page.evaluate(() => document.fonts.ready);
    await shot(page, `${entry.ref}-ar-1080`);
  });
}

test("Main-EN: the home page in English", async ({ page }) => {
  await page.setViewportSize({ width: 1080, height: 900 });
  await page.goto("/en");
  await page.evaluate(() => document.fonts.ready);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await shot(page, "Main-en-1080");
  expect(await axe(page), "axe violations").toEqual([]);
});

// ── Header, footer, mobile menu ───────────────────────────────────────────────────────────────
test("the header buttons go to /commander and /connexion", async ({ page }) => {
  for (const code of ["fr", "ar", "en"]) {
    await open(page, `/${code}`);
    const header = page.locator("header");
    await expect(header.locator('a[href$="/commander"]').first()).toHaveAttribute(
      "href",
      `/${code}/commander`,
    );
    await expect(header.locator('a[href$="/connexion"]').first()).toHaveAttribute(
      "href",
      `/${code}/connexion`,
    );
  }
  await page.goto("/fr"); // default wait: the click below needs the page interactive
  await page.locator("header").getByRole("link", { name: "Commander" }).click();
  // /commander opens the first step of the order (W11).
  await expect(page).toHaveURL(/\/fr\/commander\/expediteur$/);
  await expect(page.getByRole("heading", { level: 1, name: "D'où part le colis ?" })).toBeVisible();
});

test("the nav marks the current page and nothing on zones, contact, livreur or legal", async ({
  page,
}) => {
  const current = page
    .getByRole("navigation", { name: "Navigation principale" })
    .locator('[aria-current="page"]');
  await open(page, "/fr/aide");
  await expect(current).toHaveText("Aide");
  await open(page, "/fr");
  await expect(current).toHaveText("Accueil");
  for (const url of [
    "/fr/zones",
    "/fr/contact",
    "/fr/livreur",
    "/fr/legal/cgv",
    "/fr/fermer-mon-compte",
  ]) {
    await open(page, url);
    await expect(current, url).toHaveCount(0);
  }
});

// The header collapses into the burger menu below 1100 px (the French nav does not fit in 900-1099 px,
// even compact). From 1200 px it has the mockup sizes: logo 42 px, buttons 44 px high.
const NAV_LABEL = {
  fr: "Navigation principale",
  en: "Main navigation",
  ar: "التنقل الرئيسي",
} as const;
/** The header has another button, light or dark (ESP-07). */
const burger = (page: Page) => page.locator('header button[aria-controls="mobile-menu"]');
for (const code of ["fr", "ar", "en"] as const) {
  for (const width of [900, 1000, 1100, 1200, 1440]) {
    test(`header: one row, no overlap, no overflow at ${width}px (${code})`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`/${code}`);
      // The widths below depend on the web fonts: measure once they are in.
      await page.evaluate(() => document.fonts.ready);
      expect(await noOverflow(page), "horizontal overflow in px").toBeLessThanOrEqual(0);

      const info = await page.evaluate(() => {
        const header = document.querySelector("header")!;
        const items = [...header.querySelectorAll("a, button, [role=group]")]
          .filter((el) => !el.parentElement!.closest("[role=group]"))
          .map((el) => {
            const box = el.getBoundingClientRect();
            return { left: box.left, right: box.right, top: box.top, height: box.height };
          })
          .filter((box) => box.right - box.left > 0);
        const logo = header.querySelector("img")!.getBoundingClientRect().height;
        const buttons = [...header.querySelectorAll('a[href$="/connexion"], a[href$="/commander"]')]
          .map((el) => el.getBoundingClientRect().height)
          .filter((height) => height > 0);
        return { height: header.getBoundingClientRect().height, items, logo, buttons };
      });

      expect(info.height, "a second row would make the header taller than 100 px").toBeLessThan(
        100,
      );
      const sorted = [...info.items].sort((x, y) => x.left - y.left);
      for (const [index, box] of sorted.entries()) {
        expect(box.left, "inside the window").toBeGreaterThanOrEqual(0);
        expect(box.right, "inside the window").toBeLessThanOrEqual(width);
        if (index > 0) {
          expect(box.left, "no overlap").toBeGreaterThanOrEqual(sorted[index - 1]!.right - 0.5);
        }
      }
      const centres = info.items.map((box) => box.top + box.height / 2);
      expect(Math.max(...centres) - Math.min(...centres), "one row").toBeLessThan(6);

      const nav = page.getByRole("navigation", { name: NAV_LABEL[code] });
      if (width < 1100) {
        await expect(burger(page)).toBeVisible();
        await expect(nav).toBeHidden();
      } else {
        await expect(burger(page)).toBeHidden();
        await expect(nav.getByRole("link")).toHaveCount(5);
        expect(info.buttons).toHaveLength(2);
        expect(Math.round(info.logo)).toBe(width >= 1200 ? 42 : 32);
        for (const height of info.buttons) expect(Math.round(height)).toBe(width >= 1200 ? 44 : 36);
      }
    });
  }
}

test("the footer has three link columns and no Cookies link", async ({ page }) => {
  await page.goto("/fr");
  const footer = page.locator("footer");
  for (const name of ["Services", "Aide", "Légal"]) {
    await expect(footer.getByRole("heading", { name })).toBeVisible();
  }
  await expect(footer.locator('a[href$="/legal/cgv"]')).toBeVisible();
  await expect(footer.locator('a[href$="/legal/confidentialite"]')).toBeVisible();
  await expect(footer.locator('a[href$="/legal/mentions-legales"]')).toBeVisible();
  await expect(footer.getByRole("link", { name: /cookies/i })).toHaveCount(0);
  await expect(footer).toContainText("[TÉLÉPHONE] · [E-MAIL] · [ADRESSE]");
});

for (const code of ["fr", "ar"] as const) {
  test(`the mobile menu opens, shows links and closes with Escape (${code})`, async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await page.goto(`/${code}`);
    const toggle = burger(page);
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    const menu = page.locator("#mobile-menu");
    await expect(menu).toBeVisible();
    await expect(menu.getByRole("link")).toHaveCount(5 + 3 + 2); // 5 pages, 3 languages, 2 buttons
    expect(await noOverflow(page)).toBeLessThanOrEqual(0);
    expect(await axe(page), "axe violations").toEqual([]);
    await shot(page, `mobile-menu-${code}-360`);
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(toggle).toBeFocused();
  });
}

// ── Tracking (W04, SUI-01) ────────────────────────────────────────────────────────────────────
test("tracking: a found parcel shows status, ETA, history and no personal data", async ({
  page,
}) => {
  await page.goto("/fr/suivi");
  await page.getByLabel("Numéro de suivi").fill(" fg-7k4m-2qxp ");
  await page.getByRole("button", { name: "Suivre" }).click();
  await expect(page.getByText("Arrivée estimée")).toBeVisible();
  const main = page.locator("main");
  await expect(main).toContainText(/14\u00a0h\u00a020/);
  await expect(main.getByText("Votre livraison est en cours")).toBeVisible();
  await expect(main.getByText("En route").first()).toBeVisible();
  await expect(main).toContainText("Confirmée");
  await expect(main).toContainText("[VILLE DE DÉPART]");
  await expect(main).toContainText("[VILLE D'ARRIVÉE]");
  for (const secret of ["Sami", "Nadia", "Yasmine", "98000001", "48,500", "4827"]) {
    await expect(main, secret).not.toContainText(secret);
  }
  expect(await axe(page), "axe violations").toEqual([]);
  await shot(page, "W04-Suivi-found-fr-1440");
});

test("tracking: unknown number and invalid format", async ({ page }) => {
  await page.goto("/fr/suivi");
  const field = page.getByLabel("Numéro de suivi");
  await field.fill("FG-0000-0000");
  await page.getByRole("button", { name: "Suivre" }).click();
  await expect(page.getByText("Numéro introuvable")).toBeVisible();

  await field.fill("12345");
  await page.getByRole("button", { name: "Suivre" }).click();
  await expect(page.locator("main [role=alert]")).toContainText("ressemble à FG-7K4M-2QXP");
  await expect(page.getByText("Numéro introuvable")).toHaveCount(0);
});

test("tracking: /suivi?n=FG-7K4M-2QXP looks the parcel up on load, in every language", async ({
  page,
}) => {
  for (const [code, text] of [
    ["fr", "Votre livraison est en cours"],
    ["en", "Your delivery is on its way"],
    ["ar", "طلبك قيد التوصيل"],
  ] as const) {
    await page.goto(`/${code}/suivi?n=FG-7K4M-2QXP`);
    await expect(page.locator("main").getByText(text).first()).toBeVisible();
  }
});

test("home: the tracking field opens /suivi?n= and refuses a bad number", async ({ page }) => {
  await page.goto("/fr");
  const field = page.getByLabel("Déjà un numéro de suivi ?");
  await field.fill("abc");
  await page.getByRole("button", { name: "Suivre" }).click();
  await expect(page.getByText("ressemble à FG-7K4M-2QXP")).toBeVisible();
  await expect(page).toHaveURL(/\/fr$/);

  await field.fill("fg-7k4m-2qxp");
  await page.getByRole("button", { name: "Suivre" }).click();
  await expect(page).toHaveURL(/\/fr\/suivi\?n=FG-7K4M-2QXP$/);
  await expect(page.getByText("Arrivée estimée")).toBeVisible();
});

test("home: Voir le prix carries the addresses through the draft, with nothing in the URL", async ({
  page,
}) => {
  await page.goto("/fr");
  await page.getByLabel("Départ").fill("Avenue Habib Bourguiba");
  await page.getByLabel("Arrivée").fill("Rue Ibn Khaldoun");
  await page.getByRole("button", { name: "Voir le prix" }).click();
  await expect(page).toHaveURL(/\/fr\/commander\/expediteur$/);
  expect(page.url()).not.toContain("?");
  expect(decodeURIComponent(page.url())).not.toMatch(/Bourguiba|Khaldoun/);
  // The typed address is in the draft, not yet confirmed: a suggestion or the pin is still needed.
  await expect(page.getByRole("textbox", { name: "Adresse de collecte", exact: true })).toHaveValue(
    "Avenue Habib Bourguiba",
  );
  const draft = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("fg.order.draft.v1") ?? "null"),
  );
  expect(draft.sender.address).toMatchObject({ text: "Avenue Habib Bourguiba", confirmed: false });
  expect(draft.recipient.address).toMatchObject({ text: "Rue Ibn Khaldoun", confirmed: false });
});

// ── Zone check (W05, FE-04) ───────────────────────────────────────────────────────────────────
test("zones: in zone, out of zone, unknown address, too short", async ({ page }) => {
  await page.goto("/fr/zones");
  const field = page.getByLabel("Votre adresse");
  const submit = page.getByRole("button", { name: "Vérifier" });

  // The W05 mockup's answer, "Express et Standard", is the two-service fixture address. The
  // addresses of the order mockups offer the three services of W14 (lib/data/zones.ts).
  await field.fill("Rue de Marseille");
  await submit.click();
  await expect(page.getByText("Cette adresse est desservie.")).toBeVisible();
  await expect(page.getByText("Services disponibles : Express et Standard.")).toBeVisible();

  await field.fill("Rue Ibn Khaldoun");
  await submit.click();
  await expect(
    page.getByText("Services disponibles : Express, Standard et Programmée."),
  ).toBeVisible();
  await expect(page.getByRole("link", { name: "Commander" }).last()).toHaveAttribute(
    "href",
    "/fr/commander",
  );

  await field.fill("Route de Sousse, km 40");
  await submit.click();
  await expect(page.getByText("Nous n'y livrons pas encore.")).toBeVisible();
  await expect(page.getByText("Cette adresse est desservie.")).toHaveCount(0);

  await field.fill("12 rue des Orangers");
  await submit.click();
  await expect(page.getByText("Adresse non reconnue.")).toBeVisible();

  await field.fill("ab");
  await submit.click();
  await expect(page.getByText("Saisissez au moins 3 caractères.")).toBeVisible();
});

test("zones: Lancement à [VILLE] stays visible and there is no city list or map", async ({
  page,
}) => {
  await page.goto("/fr/zones");
  await expect(page.getByText("Lancement à [VILLE].")).toBeVisible();
  await expect(page.locator("main svg[role=img]")).toHaveCount(0);
});

// ── Contact (W07, FE-06) ──────────────────────────────────────────────────────────────────────
async function fillContact(page: Page) {
  await page.getByRole("textbox", { name: "Nom", exact: true }).fill("Test Client");
  await page.getByRole("textbox", { name: "Téléphone", exact: true }).fill("+216 20 000 000");
  await page.getByRole("textbox", { name: "E-mail", exact: true }).fill("client@example.com");
  await page
    .getByRole("textbox", { name: "Message", exact: true })
    .fill("Bonjour, ceci est un test.");
}

const tickCaptcha = async (page: Page) => {
  const box = page.getByLabel("Je ne suis pas un robot");
  // The mock asks for a token first, so the box ticks a moment after the click.
  await box.click();
  await expect(box).toBeChecked();
};

test("contact: the ticket is opened once the captcha is ticked", async ({ page }) => {
  await page.goto("/fr/contact");
  await page.waitForLoadState("networkidle"); // hydrated before the form is used (RV-10)
  await fillContact(page);
  await tickCaptcha(page);
  await page.getByRole("button", { name: "Envoyer ma demande" }).click();
  await expect(page.getByText("Votre demande est enregistrée.")).toBeVisible();
  await expect(page.getByText("TK-20481")).toBeVisible();
  await expect(page.getByText("accusé de réception")).toBeVisible();
  expect(await axe(page), "axe violations").toEqual([]);
  await shot(page, "W07-Contact-confirmation-fr-1440");
});

test("contact: refuses to send without the captcha, and shows field errors", async ({ page }) => {
  await page.goto("/fr/contact");
  await page.waitForLoadState("networkidle"); // hydrated before the form is used (RV-10)
  await page.getByRole("button", { name: "Envoyer ma demande" }).click();
  await expect(page.getByText("Ce champ est obligatoire.").first()).toBeVisible();
  await expect(page.getByText("Confirmez que vous n'êtes pas un robot.")).toBeVisible();
  await expect(page.getByText("Votre demande est enregistrée.")).toHaveCount(0);
});

test("contact: an empty tracking number is valid, a wrong one is not", async ({ page }) => {
  await page.goto("/fr/contact");
  await page.waitForLoadState("networkidle"); // hydrated before the form is used (RV-10)
  await fillContact(page);
  await tickCaptcha(page);
  await page.getByLabel("Numéro de suivi (facultatif)").fill("FG-12");
  await page.getByRole("button", { name: "Envoyer ma demande" }).click();
  await expect(page.getByText("ressemble à FG-7K4M-2QXP")).toBeVisible();
  await page.getByLabel("Numéro de suivi (facultatif)").fill("fg-7k4m-2qxp");
  await page.getByRole("button", { name: "Envoyer ma demande" }).click();
  await expect(page.getByText("Votre demande est enregistrée.")).toBeVisible();
});

test("contact: an attachment of exactly 5 MB is accepted, one byte more is refused", async ({
  page,
}) => {
  const FIVE_MB = 5 * 1024 * 1024;
  await page.goto("/fr/contact");
  await page.waitForLoadState("networkidle"); // hydrated: a file chosen before it would never reach the form (RV-10)
  const input = page.locator('input[type="file"]');

  await input.setInputFiles({
    name: "exact.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.alloc(FIVE_MB),
  });
  await expect(page.getByText("exact.pdf")).toBeVisible();
  await expect(page.getByText("Le fichier dépasse 5 Mo.")).toHaveCount(0);

  await page.getByRole("button", { name: "Retirer la pièce jointe" }).click();
  await input.setInputFiles({
    name: "over.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.alloc(FIVE_MB + 1),
  });
  await expect(page.getByText("Le fichier dépasse 5 Mo.")).toBeVisible();

  // and the form does not send while the file is too large
  await fillContact(page);
  await tickCaptcha(page);
  // The refused submit puts the focus on the file field (react-hook-form focuses the ref of the
  // first invalid field): the real signal that the form handled the click.
  const send = page.getByRole("button", { name: "Envoyer ma demande" });
  await send.click();
  await expect(input).toBeFocused();
  // The input is off screen, so a keyboard user must see the ring on the visible chip (computed
  // style, not a class name).
  const chip = page.locator("main form div").filter({ hasText: "over.pdf" }).last();
  await expect(chip).toHaveCSS("outline-style", "solid");
  await expect(chip).toHaveCSS("outline-width", "2px");
  await expect(send).not.toHaveAttribute("aria-disabled", "true");
  await expect(page.getByText("Votre demande est enregistrée.")).toHaveCount(0);
  await expect(page.getByText("Le fichier dépasse 5 Mo.")).toBeVisible();
});

test("contact: ?type=devis preselects Devis; the three request types exist", async ({ page }) => {
  await page.goto("/fr/contact?type=devis");
  const select = page.getByLabel("Votre demande");
  await expect(select).toHaveValue("quote");
  await expect(select.locator("option")).toHaveText(["Question", "Devis", "Réclamation"]);
  await page.goto("/fr/contact");
  await page.waitForLoadState("networkidle"); // hydrated before the form is used (RV-10)
  await expect(select).toHaveValue("question");
});

test("merchants: Demander un devis scrolls to the section and its form sends a quote request", async ({
  page,
}) => {
  await page.goto("/fr/commercants");
  await page.waitForLoadState("networkidle"); // hydrated before the form is used (RV-10)
  const quote = page.getByRole("link", { name: "Demander un devis" });
  await expect(quote).toHaveAttribute("href", "#devis");
  await expect(page.locator("#devis")).toContainText("Parlons de vos volumes");
  await quote.click();
  await expect(page.locator("#devis form")).toBeInViewport();
  await expect(page.locator('a[href*="/contact?type=devis"]')).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Créer un compte" })).toHaveAttribute(
    "href",
    "/fr/inscription",
  );
  await expect(page.getByText("API et module WooCommerce.")).toBeVisible();

  const form = page.locator("#devis");
  await form.getByRole("textbox", { name: "Nom de la boutique" }).fill("Boutique Essai");
  await form.getByRole("textbox", { name: "Téléphone" }).fill("+216 20 000 000");
  await form.getByRole("textbox", { name: "E-mail" }).fill("boutique@example.com");
  await form.getByRole("combobox", { name: "Colis par mois" }).selectOption("from50to200");
  await tickCaptcha(page);
  await form.getByRole("button", { name: "Recevoir ma proposition" }).click();
  await expect(form.getByText("Votre demande est enregistrée.")).toBeVisible();
  await expect(form.locator("form")).toHaveCount(0);
});

// ── Help, legal, services ─────────────────────────────────────────────────────────────────────
test("help: topics filter the questions, search finds across topics", async ({ page }) => {
  await page.goto("/fr/aide");
  await expect(page.getByText("garanti 15 minutes")).toBeVisible();
  await expect(page.getByText("10 minutes")).toHaveCount(0);
  await expect(page.getByText("Puis-je annuler ma commande ?")).toBeVisible();

  // No question for merchants: their theme is a link to their page.
  await expect(page.getByRole("main").getByRole("link", { name: "Commerçants" })).toHaveAttribute(
    "href",
    "/fr/commercants",
  );
  await page.getByRole("button", { name: "Suivi et livraison" }).click();
  await expect(page.getByText("À quoi sert le code de remise ?")).toBeVisible();
  await expect(page.getByText("Puis-je annuler ma commande ?")).toHaveCount(0);

  await page.getByLabel("Rechercher dans l'aide").fill("facture");
  await expect(page.getByText("Comment obtenir ma facture ?")).toBeVisible();
  await page.getByLabel("Rechercher dans l'aide").fill("zzzz");
  await expect(page.getByText("Aucune question ne correspond à votre recherche.")).toBeVisible();
});

test("FE-10: at 360 px the shipment type and the weight are stacked", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto("/en/services");
  const type = await page.locator('#simulateur select[name="parcelType"]').boundingBox();
  const weight = await page.locator('#simulateur input[name="weight"]').boundingBox();
  expect(weight!.y).toBeGreaterThan(type!.y + type!.height);
});

for (const [locale, messages] of Object.entries({ fr, ar, en })) {
  test(`FE-05 help: every question has its answer in ${locale}`, async ({ page }) => {
    const { questions, topics } = messages.help;
    await page.goto(`/${locale}/aide`);
    await page.waitForLoadState("networkidle");
    const main = page.locator("main");
    const answers = {
      // R205 R801: on the mock, today's values.
      order: [questions.price.aPlain.split(".")[0]!, questions.cancel.a],
      tracking: [questions.absent.a, questions.deliveryCode.a],
      payment: [questions.invoice.aWithSpace],
      claims: [locale === "ar" ? "48 ساعة" : "48 h"],
    };
    for (const [topic, texts] of Object.entries(answers)) {
      await page
        .getByRole("button", { name: topics[topic as keyof typeof answers], exact: true })
        .click();
      for (const text of texts) await expect(main).toContainText(text);
      await expect(main).not.toContainText(messages.placeholders.answer);
    }
  });
}

test("legal: four documents with [TEXTE], unknown document is a 404, /legal opens the CGV", async ({
  page,
}) => {
  await page.goto("/fr/legal/confidentialite");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Politique de confidentialité");
  await expect(page.getByText("[TEXTE]")).toBeVisible();
  await expect(page.getByRole("link", { name: "Confidentialité" }).first()).toHaveAttribute(
    "aria-current",
    "page",
  );

  await page.goto("/fr/legal/cgv");
  await expect(page.getByText("[TEXTE]")).toHaveCount(4);

  const missing = await page.goto("/fr/legal/nope");
  expect(missing?.status()).toBe(404);

  await page.goto("/fr/legal");
  await expect(page).toHaveURL(/\/fr\/legal\/cgv$/);
});

test("FE-02 FE-03 services: no simulator, placeholders for prices, hours, limits and fees", async ({
  page,
}) => {
  await page.goto("/fr/services");
  const main = page.locator("main");
  await expect(main.getByText("[PRIX] TND")).toHaveCount(3);
  await expect(main.getByText("[HEURE]")).toHaveCount(3);
  await expect(main.getByText("[LIMITE]")).toHaveCount(4);
  await expect(main.getByText("[TARIF]")).toHaveCount(5); // T43 R505: the travel fee is the fifth
  await expect(main).toContainText("[LISTE À VALIDER PAR Apex Delivery]");
  await expect(main).not.toContainText("La veille");
  await expect(main).not.toContainText("Estimer un prix");
  await expect(main).not.toContainText("11,305");
});

for (const [code, placeholders] of Object.entries({
  fr: ["[HEURE]", "[LIMITE]", "[LISTE À VALIDER PAR Apex Delivery]"],
  en: ["[TIME]", "[LIMIT]", "[LIST TO BE VALIDATED BY Apex Delivery]"],
  ar: ["[الساعة]", "[الحد]", "[قائمة يعتمدها Apex Delivery]"],
})) {
  for (const viewport of VIEWPORTS) {
    test(`FE-02 FE-03 services in ${code} at ${viewport.width} px with nothing set`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await page.goto(`/${code}/services`);
      const main = page.locator("main");
      await expect(main.getByText(placeholders[0]!)).toHaveCount(3);
      await expect(main.getByText(placeholders[1]!)).toHaveCount(4);
      await expect(main).toContainText(placeholders[2]!);
      expect(await noOverflow(page)).toBeLessThanOrEqual(0);
      expect(await axe(page)).toEqual([]);
    });
  }
}

// ── Placeholders in the three languages, time format ──────────────────────────────────────────
test("placeholders render in fr, ar and en", async ({ page }) => {
  const expected = {
    fr: ["[PRIX] TND", "[VILLE]", "[TÉLÉPHONE]"],
    en: ["[PRICE] TND", "[CITY]", "[PHONE]"],
    ar: ["[السعر] د.ت", "[المدينة]", "[الهاتف]"],
  } as const;
  for (const [code, texts] of Object.entries(expected)) {
    await page.goto(`/${code}`);
    for (const text of texts) {
      await expect(page.locator("body"), `${code} ${text}`).toContainText(text);
    }
  }
});

test("the time shows 14 h 20 in French and 14:20 in English and Arabic", async ({ page }) => {
  await page.goto("/fr");
  await expect(page.locator("main").first()).toContainText(/14\u00a0h\u00a020/);
  for (const code of ["en", "ar"]) {
    await page.goto(`/${code}`);
    await expect(page.locator("main")).toContainText("14:20");
  }
});

// ── Metadata ──────────────────────────────────────────────────────────────────────────────────
for (const entry of PAGES.filter((item) => !("status" in item))) {
  test(`metadata: title, description and hreflang on ${entry.ref}`, async ({ page }) => {
    for (const code of ["fr", "ar", "en"]) {
      await page.goto(`/${code}${entry.path}`);
      await expect(page).toHaveTitle(/Apex Delivery/);
      expect(await page.locator('meta[name="description"]').getAttribute("content")).toBeTruthy();

      const links = await page
        .locator('link[rel="alternate"][hreflang]')
        .evaluateAll((nodes) =>
          nodes.map((node) => [node.getAttribute("hreflang"), node.getAttribute("href")]),
        );
      const byLang = Object.fromEntries(links);
      expect(Object.keys(byLang).sort()).toEqual(["ar", "en", "fr", "x-default"]);
      expect(byLang.fr).toMatch(new RegExp(`/fr${entry.path}$`));
      expect(byLang.ar).toMatch(new RegExp(`/ar${entry.path}$`));
      expect(byLang.en).toMatch(new RegExp(`/en${entry.path}$`));
      expect(byLang["x-default"]).toMatch(new RegExp(`/fr${entry.path}$`));
      const canonical = await page.locator('link[rel="canonical"]').getAttribute("href");
      expect(canonical).toMatch(new RegExp(`/${code}${entry.path}$`));
    }
  });
}

// GH-92: one test per URL, so the 30 s budget covers one navigation, not eighteen.
const NOINDEX_URLS = [
  "/fr/commander",
  "/fr/commander/expediteur",
  "/fr/commander/destinataire",
  "/fr/commander/colis",
  "/fr/commander/service",
  "/fr/commander/verification",
  "/fr/commander/code",
  "/fr/commander/confirmation",
  "/fr/commander/hors-zone",
  "/fr/connexion",
  "/fr/inscription",
  "/fr/code",
  "/fr/mot-de-passe",
  "/fr/mot-de-passe/nouveau",
  "/fr/google-telephone",
  "/fr/compte",
  "/fr/pro",
  "/fr/pro/etiquettes",
  "/fr/pro/retours",
];

for (const url of NOINDEX_URLS) {
  test(`GH-92 ${url} is noindex`, async ({ page }) => {
    await page.goto(url);
    // A client redirect (e.g. /commander to its first step) can briefly leave the old page's tag
    // next to the new one: every robots tag present must say noindex.
    const robots = page.locator('meta[name="robots"]');
    await expect(robots.first()).toHaveAttribute("content", /noindex/);
    for (const content of await robots.evaluateAll((tags) =>
      tags.map((tag) => tag.getAttribute("content")),
    )) {
      expect(content, url).toMatch(/noindex/);
    }
  });
}

test("GH-92 public pages are not noindex", async ({ page }) => {
  await page.goto("/fr/services");
  await expect(page.locator('meta[name="robots"]')).toHaveCount(0);
});

// FE-08 added the sitemap and the home JSON-LD (e2e/seo.spec.ts).
// FE-09 added the cookie banner and the measurement after consent (e2e/analytics.spec.ts). Here a refusal is
// already stored (playwright.config.ts): no banner, no tracker, the footer link is the only cookie text.
test("no structured data off the home page; with a refusal stored, no banner and no analytics", async ({
  page,
}) => {
  const stats: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/stats/")) stats.push(request.url());
  });
  await page.goto("/fr/services");
  await expect(page.locator('script[type="application/ld+json"]')).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Mesure d'audience" })).toHaveCount(0);
  await expect(page.getByText(/cookies?/i)).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Gérer les cookies" })).toBeVisible();
  expect(stats).toEqual([]);
  expect(await page.evaluate(() => "_paq" in window)).toBe(false);
});

// ── Fixes after the review of PR #4 ───────────────────────────────────────────────────────────
test.describe("without JavaScript", () => {
  test.use({ javaScriptEnabled: false });

  test("/fr/suivi has its h1 and its form", async ({ page }) => {
    await page.goto("/fr/suivi");
    await expect(page.getByRole("heading", { level: 1, name: "Suivre un colis" })).toBeVisible();
    await expect(page.getByLabel("Numéro de suivi")).toBeVisible();
    await expect(page.getByRole("button", { name: "Suivre" })).toBeVisible();
  });

  test("/fr/contact has its form", async ({ page }) => {
    await page.goto("/fr/contact");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Envoyer ma demande" })).toBeVisible();
  });

  test("ESP-02 R105 /fr/fermer-mon-compte reads in full without JavaScript", async ({ page }) => {
    await page.goto("/fr/fermer-mon-compte");
    const main = page.locator("main");
    await expect(main.getByRole("heading", { level: 1 })).toHaveText(fr.closeAccount.title);
    await expect(main.locator("ol > li")).toHaveCount(6);
    await expect(main.locator('a[href="/fr/compte/profil"]')).toBeVisible();
    await expect(main.locator('a[href="/fr/mot-de-passe"]')).toBeVisible();
    await expect(main.locator('a[href="/fr/contact"]')).toBeVisible();
  });

  test("forms that take personal data post, so nothing reaches the URL", async ({ page }) => {
    for (const url of ["/fr/contact", "/fr/livreur", "/fr/zones"]) {
      await page.goto(url);
      const methods = await page
        .locator("main form")
        .evaluateAll((forms) => forms.map((form) => (form as HTMLFormElement).method));
      expect(methods.length, url).toBeGreaterThan(0);
      for (const method of methods) expect(method, url).toBe("post");
    }
    await page.goto("/fr");
    // The home inputs have names now (decision 3), and the form posts: never a GET with addresses.
    const quote = page.locator("main form").first();
    expect(await quote.evaluate((form) => (form as HTMLFormElement).method)).toBe("post");
    expect(await quote.locator("input[name]").count()).toBe(2);
  });
});

test("tracking: a search puts the code in the URL and the field follows it", async ({ page }) => {
  await page.goto("/fr/suivi");
  await page.getByLabel("Numéro de suivi").fill(" fg-7k4m-2qxp ");
  await page.getByRole("button", { name: "Suivre" }).click();
  await expect(page).toHaveURL(/\/fr\/suivi\?n=FG-7K4M-2QXP$/);
  await expect(page.getByText("Arrivée estimée")).toBeVisible();
  await expect(page.getByLabel("Numéro de suivi")).toHaveValue("FG-7K4M-2QXP");
});

test("tracking: the Suivre button keeps the focus while searching", async ({ page }) => {
  await page.goto("/fr/suivi");
  await page.getByLabel("Numéro de suivi").fill("FG-7K4M-2QXP");
  const button = page.getByRole("button", { name: /Suivre|Recherche/ });
  await button.focus();
  await page.keyboard.press("Enter");
  await expect(button).toBeFocused();
  await expect(page.getByText("Arrivée estimée")).toBeVisible();
  await expect(button).toBeFocused();
});

test("tracking: a badly formed number does not change the URL", async ({ page }) => {
  await page.goto("/fr/suivi?n=FG-7K4M-2QXP");
  await expect(page.getByText("Arrivée estimée")).toBeVisible();
  await page.getByLabel("Numéro de suivi").fill("abc");
  await page.getByRole("button", { name: "Suivre" }).click();
  await expect(page.locator("main [role=alert]")).toContainText("ressemble à FG-7K4M-2QXP");
  await expect(page).toHaveURL(/\/fr\/suivi\?n=FG-7K4M-2QXP$/);
  await expect(page.getByText("Arrivée estimée")).toHaveCount(0);
});

test("tracking: /suivi?n=fg-7k4m-2qxp shows the uppercase code", async ({ page }) => {
  await page.goto("/fr/suivi?n=fg-7k4m-2qxp");
  await expect(page.getByLabel("Numéro de suivi")).toHaveValue("FG-7K4M-2QXP");
  await expect(page.getByText("Arrivée estimée")).toBeVisible();
});

test("tracking: the nav link Suivre un colis clears the result and the field", async ({ page }) => {
  await page.goto("/fr/suivi?n=FG-7K4M-2QXP");
  await expect(page.getByText("Arrivée estimée")).toBeVisible();
  await page
    .getByRole("navigation", { name: "Navigation principale" })
    .getByRole("link", { name: "Suivre un colis" })
    .click();
  await expect(page).toHaveURL(/\/fr\/suivi$/);
  await expect(page.getByText("Arrivée estimée")).toHaveCount(0);
  await expect(page.getByLabel("Numéro de suivi")).toHaveValue("");
  await expect(page.getByText("Où est votre colis ?")).toBeVisible();
});

for (const lang of ["fr", "ar", "en"] as const) {
  for (const ended of ENDED_STATES) {
    test(`SUI-01 D5: /suivi of a ${ended.status} order shows no arrival time, ${lang} at 360px`, async ({
      page,
    }) => {
      const t = { fr, ar, en }[lang];
      await page.clock.setFixedTime(new Date("2026-12-26T09:00:00.000Z"));
      await page.setViewportSize({ width: 360, height: 800 });
      await page.goto(`/${lang}/suivi?n=FG-7K4M-2QXP`);
      const main = page.locator("main");
      await expect(main.getByText(t.tracking.arrival)).toBeVisible();
      await endOrder(page, ended.status, [ended.parcel]);
      await page.reload();
      const sentence = main.getByText(ended.text[lang], { exact: true });
      // once: on a canceled order the client line would only repeat it
      await expect(sentence).toHaveCount(1);
      await expect(sentence).toBeVisible();
      const date = formatDateParts(ENDED_AT, lang, "dateTime")
        .map((part) => part.text)
        .join("");
      await expect(main.getByTestId("ended-summary")).toContainText(date);
      await expect(main).not.toContainText(t.tracking.arrival);
      await expect(main).not.toContainText(t.placeholders.time);
      await expect(main).not.toContainText(/14[\s\u00a0]?h[\s\u00a0]?20|14:20|2:20/);
      expect(await noOverflow(page)).toBeLessThanOrEqual(0);
      expect(await axe(page), "axe violations").toEqual([]);
      await shot(page, `D5-suivi-${ended.status}-${lang}-360`);
    });
  }
}

test("tracking: an outcome order shows its client wording and the detail per parcel", async ({
  page,
}) => {
  // FG-5A1Y-0011 is the T19 fixture: 2 parcels handed over, 1 returned.
  for (const [lang, wording, handed, line] of [
    ["fr", "Issue de la livraison : Livrée en partie", "Remis", "Colis 1 : Remis"],
    ["en", "Delivery outcome: Partially delivered", "Handed over", "Parcel 1: Handed over"],
    ["ar", "نتيجة التوصيل: تم التسليم جزئيًا", "تم التسليم", "الطرد 1: تم التسليم"],
  ] as const) {
    await page.goto(`/${lang}/suivi?n=FG-5A1Y-0011`);
    const main = page.locator("main");
    await expect(main.getByText(wording)).toBeVisible();
    await expect(main.getByText(handed, { exact: false }).first()).toBeVisible();
    await expect(main.locator("ul li")).toHaveCount(3);
    // the punctuation belongs to the language: no French " :" in en or ar
    await expect(main.locator("ul li").first()).toHaveText(line);
    for (const secret of ["Omar", "Sami", "98000001", "20000012", "Sousse"]) {
      await expect(main, secret).not.toContainText(secret);
    }
    expect(await axe(page), `axe ${lang}`).toEqual([]);
  }
});

test("contact: what is typed and focused before the scripts load is kept", async ({ page }) => {
  const loadScripts = await openBeforeScripts(page, "/fr/contact");
  const box = page.getByLabel("Je ne suis pas un robot");
  await fillContact(page);
  await page.getByLabel("Votre demande").selectOption("claim");
  await box.focus();

  await loadScripts();
  await expect(box).toBeFocused();
  await expect(page.getByLabel("Votre demande")).toHaveValue("claim");
  await expect(page.getByRole("textbox", { name: "Nom", exact: true })).toHaveValue("Test Client");

  // the form has the values too, not only the page: it sends without typing them again
  await page.keyboard.press("Space");
  await expect(box).toBeChecked();
  await page.getByRole("button", { name: "Envoyer ma demande" }).click();
  await expect(page.getByText("Votre demande est enregistrée.")).toBeVisible();
});

test("contact: the captcha keeps the keyboard focus while it checks", async ({ page }) => {
  await openForm(page, "/fr/contact"); // a key press before React is attached requests no token (RV-10)
  const box = page.getByLabel("Je ne suis pas un robot");
  await box.focus();
  await page.keyboard.press("Space");
  // right after the key press, while the mock token is requested: still focused, never disabled
  await expect(box).toBeFocused();
  await expect(box).toBeEnabled();
  await expect(box).toBeChecked();
  await expect(box).toBeFocused();
  await expect(box).toBeEnabled();
  // the keyboard still works: Space again unticks it
  await page.keyboard.press("Space");
  await expect(box).not.toBeChecked();
  await expect(box).toBeFocused();
});

test("contact: after sending, the focus is on the confirmation", async ({ page }) => {
  await page.goto("/fr/contact");
  await fillContact(page);
  await tickCaptcha(page);
  await page.getByRole("button", { name: "Envoyer ma demande" }).click();
  const confirmation = page.locator('div[tabindex="-1"]', {
    hasText: "Votre demande est enregistrée.",
  });
  await expect(confirmation).toBeVisible();
  await expect(confirmation).toBeFocused();
  await expect(confirmation).toHaveCSS("outline-style", "solid");
  await expect(confirmation).toHaveCSS("outline-width", "2px");
});

test("contact: ?type= with an unknown value or an Object.prototype name means Question", async ({
  page,
}) => {
  for (const value of ["constructor", "__proto__", "toString", "nope"]) {
    await page.goto(`/fr/contact?type=${value}`);
    await expect(page.getByLabel("Votre demande")).toHaveValue("question");
  }
  await page.goto("/fr/contact?type=RECLAMATION");
  await expect(page.getByLabel("Votre demande")).toHaveValue("claim");
});

// ── ESP-02: how to close an account (Google Play asks for a public web link) ──────────────────
for (const [code, messages] of [
  ["fr", fr],
  ["ar", ar],
  ["en", en],
] as const) {
  test(`ESP-02 R105 /${code}: a signed-out visitor reads how to close a GOFAST account`, async ({
    page,
  }) => {
    const t = createTranslator({ locale: code, messages });
    // Rich texts: the words of the link stay, the tags go.
    const plain = (key: string, values: Record<string, string>) =>
      t.markup(key as never, { ...values, link: (chunks: string) => chunks } as never);
    const text = messages.closeAccount;
    const close = messages.profile.account.close;
    const confirm = messages.profile.close.confirm;
    const profile = messages.account.nav.profile;
    const forgot = messages.auth.forgot.title;

    await page.goto(`/${code}`);
    await page
      .locator("footer")
      .getByRole("link", { name: messages.footer.closeAccount, exact: true })
      .click();
    await expect(page).toHaveURL(new RegExp(`/${code}/fermer-mon-compte$`));

    const main = page.locator("main");
    await expect(main.getByRole("heading", { level: 1 })).toHaveText(text.title);
    await expect(main.getByRole("heading", { level: 1 })).toContainText("Apex Delivery");
    await expect(main.locator("ol").nth(0).locator("li")).toHaveText([
      plain("closeAccount.app.open", { account: messages.clientApp.tabs.account }),
      plain("closeAccount.app.tap", { close }),
      plain("closeAccount.app.confirm", { confirm }),
    ]);
    await expect(main.locator("ol").nth(1).locator("li")).toHaveText([
      plain("closeAccount.site.signIn", { profile }),
      plain("closeAccount.site.close", { section: messages.profile.account.title, close }),
      plain("closeAccount.site.confirm", { confirm }),
    ]);
    const section = (title: string) =>
      main.locator("article > section").filter({ has: page.getByRole("heading", { name: title }) });
    await expect(section(text.refused.title).locator("li")).toHaveText([
      text.refused.orders,
      text.refused.payment,
      text.refused.claims,
    ]);
    await expect(section(text.erased.title).locator("li")).toHaveText([
      text.erased.identity,
      text.erased.access,
      text.erased.unused,
      text.erased.instructions,
      text.erased.messages,
    ]);
    const invoices = t("closeAccount.kept.invoices", { years: 10 });
    const proofs = t("closeAccount.kept.proofs", { months: 12 });
    expect(invoices).toContain("10");
    expect(proofs).toContain("12");
    await expect(section(text.kept.title).locator("li")).toHaveText([
      invoices,
      proofs,
      text.kept.orders,
      text.kept.claims,
      text.kept.feedback,
    ]);

    await expect(main.getByRole("link")).toHaveCount(3);
    await expect(main.locator("ol").nth(1).getByRole("link", { name: profile })).toHaveAttribute(
      "href",
      `/${code}/compte/profil`,
    );
    await expect(main.getByRole("link", { name: forgot })).toHaveAttribute(
      "href",
      `/${code}/mot-de-passe`,
    );
    await expect(section(text.help.title).getByRole("link")).toHaveAttribute(
      "href",
      `/${code}/contact`,
    );
  });
}

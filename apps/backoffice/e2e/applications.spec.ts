import { expect, test, type Page } from "@playwright/test";
import { LOCALES, VIEWPORTS, checkPage, fakeApi, me } from "./helpers";
import { driversFake, errorReply } from "./drivers-fixtures";
import {
  A_AMINE,
  A_SALMA,
  A_WALID,
  AMINE,
  D_ACCEPTED,
  applicationsFake,
  alreadyDecided,
  itemOf,
} from "./applications-fixtures";

// BO-11 DR19 A14 (driver applications: the list and one application) against a faked /v1 (applications-fixtures.ts).

const DECIDE_ROLES = ["logistics", "admin"] as const;
const VIEW_ROLES = ["management", "operations"] as const;
const NO_ACCESS_ROLES = ["agent", "customer_service", "accountant", "cashier"] as const;

async function open(
  page: Page,
  role: string,
  path = "",
  options: Parameters<typeof applicationsFake>[0] = {},
  locale = "fr",
) {
  const drivers = driversFake();
  const fake = applicationsFake({ drivers, ...options });
  const api = await fakeApi(page, { me: me(role), handlers: [fake.handler, drivers.handler] });
  await fake.files(page);
  await page.goto(`/${locale}/livreurs/candidatures${path}`);
  return { api, fake, drivers };
}
const reads = (api: Awaited<ReturnType<typeof fakeApi>>) =>
  api.calls.filter((c) => c.path.startsWith("/v1/driver-applications"));
/** The blob addresses given back so far (the page is watched from its first script: see the test that opens a paper). */
const revoked = (page: Page) =>
  page.evaluate(() => (window as unknown as { revoked: string[] }).revoked);
const h1 = (page: Page) => page.locator("main h1");
const tab = (page: Page, name: string) => page.getByRole("tab", { name, exact: true });
const rows = (page: Page) => page.locator("main tbody tr");
const piece = (page: Page, name: string) =>
  page.getByRole("list", { name: "Pièces" }).getByRole("button", { name: new RegExp(`^${name}`) });
const acceptButton = (page: Page) => page.getByRole("button", { name: "Accepter", exact: true });
const refuseButton = (page: Page) => page.getByRole("button", { name: "Refuser", exact: true });
const acceptDialog = (page: Page) => page.getByRole("dialog", { name: "Accepter la candidature" });
const refuseDialog = (page: Page) => page.getByRole("dialog", { name: "Refuser la candidature" });
const create = (page: Page) => acceptDialog(page).getByRole("button", { name: "Créer le compte" });
const phoneField = (page: Page) => acceptDialog(page).getByLabel("Téléphone du livreur");
const submitRefusal = (page: Page) =>
  refuseDialog(page).getByRole("button", { name: "Refuser la candidature" });

test("BO-11 DR19 A14 the drivers list links to the applications", async ({ page }) => {
  const drivers = driversFake();
  const fake = applicationsFake();
  await fakeApi(page, { me: me("operations"), handlers: [fake.handler, drivers.handler] });
  await page.goto("/fr/livreurs");
  await page.getByRole("link", { name: "Candidatures" }).click();
  await expect(h1(page)).toHaveText("Candidatures livreurs");
});

test("BO-11 DR19 A14 the list reads one tab at a time, keeps it in the address, and Back returns to it", async ({
  page,
}) => {
  const { api } = await open(page, "logistics");
  await expect(rows(page)).toHaveCount(2);
  await expect(tab(page, "À étudier")).toHaveAttribute("aria-selected", "true");
  const amine = page.getByRole("row", { name: /Amine Ben Test/ });
  await expect(amine).toContainText("CL-0001");
  await expect(amine).toContainText("+216 22 ••• 456");
  await expect(amine).not.toContainText("22 123 456");
  await expect(amine).toContainText("Aussi sur 1 autre candidature");
  await expect(amine).toContainText("Moto");
  await expect(amine).toContainText("Effacée après le");
  await expect(page.getByRole("row", { name: /Rim Exemple/ })).not.toContainText("Effacée");
  expect(reads(api).map((c) => c.search)).toEqual(["?status=received&limit=20"]);

  await tab(page, "Refusées").click();
  await expect(page).toHaveURL(/\/fr\/livreurs\/candidatures\?etat=refusees$/);
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText("Refusée");
  await expect(rows(page)).toContainText("Effacée après le");
  await tab(page, "Toutes").click();
  await expect(rows(page)).toHaveCount(4);
  await tab(page, "Acceptées").click();
  await expect(page).toHaveURL(/etat=acceptees/);
  await expect(rows(page)).toHaveCount(1);
  expect(reads(api).map((c) => c.search)).toEqual([
    "?status=received&limit=20",
    "?status=refused&limit=20",
    "?limit=20",
    "?status=accepted&limit=20",
  ]);

  await page.getByRole("link", { name: "Walid Démo" }).click();
  await expect(h1(page)).toHaveText("Walid Démo");
  await page.goBack();
  await expect(tab(page, "Acceptées")).toHaveAttribute("aria-selected", "true");
  await expect(rows(page)).toContainText("Walid Démo");
});

test("BO-11 DR19 A14 an unknown state in the address is À étudier, and each tab says when it is empty", async ({
  page,
}) => {
  const { api } = await open(page, "logistics", "?etat=zzz", { applications: [] });
  await expect(tab(page, "À étudier")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByText("Aucune candidature à étudier.")).toBeVisible();
  await tab(page, "Refusées").click();
  await expect(page.getByText("Aucune candidature refusée.")).toBeVisible();
  expect(reads(api)[0]!.search).toBe("?status=received&limit=20");
});

test("BO-11 DR19 A14 paging: next, previous, a stale cursor starts at page 1, a tab change too", async ({
  page,
}) => {
  let stale = false;
  await open(page, "logistics", "", {
    list: (query) => {
      const cursor = query.get("cursor");
      if (cursor && stale) return errorReply(400, "VALIDATION_FAILED");
      return {
        status: 200,
        body: { items: [itemOf(AMINE)], next_cursor: cursor ? null : "c2" },
      };
    },
  });
  const summary = page.getByText(/sur cette page · Page/);
  await expect(summary).toContainText("Page 1");
  await page.getByRole("button", { name: "Suivant" }).click();
  await expect(summary).toContainText("Page 2");
  await page.getByRole("button", { name: "Précédent" }).click();
  await expect(summary).toContainText("Page 1");
  await page.getByRole("button", { name: "Suivant" }).click();
  await expect(summary).toContainText("Page 2");
  await tab(page, "Toutes").click();
  await expect(summary).toContainText("Page 1");
  stale = true;
  await page.getByRole("button", { name: "Suivant" }).click();
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(summary).toContainText("Page 1");
});

test("BO-11 DR19 A14 a list that does not answer says so and retries", async ({ page }) => {
  let fail = true;
  await open(page, "admin", "", {
    list: () =>
      fail
        ? errorReply(503, "PROVIDER_UNAVAILABLE")
        : { status: 200, body: { items: [itemOf(AMINE)], next_cursor: null } },
  });
  await expect(page.getByText("Impossible de charger les candidatures.")).toBeVisible();
  fail = false;
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(rows(page)).toHaveCount(1);
});

test("BO-11 DR19 A14 no piece is read before a click; an image opens in a dialog, a PDF is saved, a missing piece is said", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const seen: string[] = [];
    (window as unknown as { revoked: string[] }).revoked = seen;
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = (url) => {
      seen.push(url);
      revoke(url);
    };
  });
  const { fake } = await open(page, "logistics", `/${A_AMINE}`);
  await expect(h1(page)).toHaveText("Amine Ben Test");
  await expect(page.getByText("+216 22 123 456")).toBeVisible();
  await expect(page.getByText(/Une autre candidature a été envoyée avec ce numéro/)).toBeVisible();
  await expect(page.getByText(/journal d'audit/)).toBeVisible();
  const tiles = page.getByRole("list", { name: "Pièces" }).getByRole("listitem");
  await expect(tiles).toHaveText([
    /^CIN.*JPEG · 1,2 Mo/,
    /^Permis.*PDF · 303 Ko/,
    /^Carte grise.*PNG/,
    /^Assurance.*JPEG/,
    /^Photo du véhicule.*WEBP/,
    /^Coordonnées bancaires.*Manquante/,
  ]);
  await expect(piece(page, "Coordonnées bancaires")).toHaveCount(0);
  expect(fake.state.opened).toEqual([]);

  await piece(page, "CIN").click();
  const dialog = page.getByRole("dialog", { name: "CIN" });
  await expect(dialog.getByRole("img", { name: "CIN" })).toHaveAttribute("src", /^blob:/);
  const fromDialog = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Télécharger" }).click();
  expect((await fromDialog).suggestedFilename()).toBe("CL-0001-cin.jpg");
  // An identity paper: its address in the browser is given back as soon as the picture closes.
  const address = await dialog.getByRole("img", { name: "CIN" }).getAttribute("src");
  expect(await revoked(page)).not.toContain(address);
  await dialog.getByRole("button", { name: "Fermer" }).click();
  await expect.poll(() => revoked(page)).toContain(address);

  const saved = page.waitForEvent("download");
  await piece(page, "Permis").click();
  expect((await saved).suggestedFilename()).toBe("CL-0001-licence.pdf");
  expect(fake.state.opened).toEqual(["cin", "licence"]);
});

for (const [name, reply, text] of [
  ["404", errorReply(404, "NOT_FOUND"), "Cette pièce n'est plus disponible."],
  ["403", errorReply(403, "ACCESS_DENIED"), "Votre rôle ne permet pas d'ouvrir cette pièce."],
  ["503", errorReply(503, "PROVIDER_UNAVAILABLE"), "Impossible d'ouvrir cette pièce"],
  ["cut", "abort", "Impossible d'ouvrir cette pièce"],
] as const) {
  test(`BO-11 DR19 A14 a piece that answers ${name} says so`, async ({ page }) => {
    await open(page, "admin", `/${A_AMINE}`, { piece: reply });
    await piece(page, "CIN").click();
    await expect(page.getByText(text)).toBeVisible();
    await expect(page.locator("main")).not.toContainText("SERVER TEXT");
  });
}

for (const role of DECIDE_ROLES) {
  test(`BO-11 DR19 A14 the ${role} refuses with a reason: blank first, then the exact body`, async ({
    page,
  }) => {
    const { fake } = await open(page, role, `/${A_AMINE}`);
    await refuseButton(page).click();
    await refuseDialog(page).getByLabel("Motif du refus").fill("   ");
    await submitRefusal(page).click();
    await expect(refuseDialog(page).getByText("Saisissez le motif du refus.")).toBeVisible();
    expect(fake.state.refusals).toEqual([]);
    await refuseDialog(page).getByLabel("Motif du refus").fill("  Permis expiré.  ");
    await submitRefusal(page).click();
    await expect(refuseDialog(page)).toHaveCount(0);
    const notice = page.getByRole("status").filter({ hasText: "Candidature refusée." });
    await expect(notice).toBeVisible();
    await expect(notice.locator("..")).toBeFocused();
    await expect(page.locator("main")).toContainText("Permis expiré.");
    await expect(page.locator("main")).toContainText("jamais envoyé au candidat");
    await expect(refuseButton(page)).toHaveCount(0);
    expect(fake.state.refusals).toEqual([{ reason: "Permis expiré." }]);
    // Nothing is left to compare: the warning about the other application goes with the decision.
    await expect(page.getByText(/Une autre candidature a été envoyée/)).toHaveCount(0);
  });
}

test("BO-11 DR19 A14 accept creates the driver and lands on their page, where the phone is registered next", async ({
  page,
}) => {
  const { fake } = await open(page, "logistics", `/${A_AMINE}`);
  await acceptButton(page).click();
  await expect(phoneField(page)).toHaveValue("+216 22 123 456");
  await create(page).click();
  await expect(page).toHaveURL(new RegExp(`/fr/livreurs/${D_ACCEPTED}$`));
  await expect(h1(page)).toHaveText("Amine Ben Test");
  await expect(page.getByRole("button", { name: "Enregistrer le téléphone" })).toBeVisible();
  expect(fake.state.accepts).toEqual([{}]);
});

test("BO-11 DR19 A14 accept: an invalid number sends nothing; phoneTaken keeps the dialog; another number is sent", async ({
  page,
}) => {
  const { fake } = await open(page, "admin", `/${A_AMINE}`, {
    accept: [errorReply(422, "RULE_REFUSED", [{ name: "phone", reason: "phoneTaken" }])],
  });
  await acceptButton(page).click();
  await phoneField(page).fill("12 34");
  await create(page).click();
  await expect(acceptDialog(page).getByText(/Numéro invalide/)).toBeVisible();
  expect(fake.state.accepts).toEqual([]);
  await phoneField(page).fill("22 123 456");
  await create(page).click();
  await expect(
    acceptDialog(page).getByText(
      "Un compte existe déjà avec ce numéro. Saisissez un autre numéro.",
    ),
  ).toBeVisible();
  await expect(phoneField(page)).toHaveValue("22 123 456");
  await phoneField(page).fill("98 123 456");
  await create(page).click();
  await expect(page).toHaveURL(new RegExp(`/fr/livreurs/${D_ACCEPTED}$`));
  expect(fake.state.accepts).toEqual([{}, { phone: "+21698123456" }]);
});

for (const step of ["accept", "refuse"] as const) {
  test(`BO-11 DR19 A14 ${step} of an application already decided: the page shows the real state and a warning`, async ({
    page,
  }) => {
    const { fake } = await open(page, "logistics", `/${A_AMINE}`, { [step]: [alreadyDecided] });
    await (step === "accept" ? acceptButton : refuseButton)(page).click();
    // Someone else refused it meanwhile.
    Object.assign(fake.state.applications[0]!, {
      status: "refused",
      decided_at: "2026-12-22T10:00:00Z",
      decided_by: { id: "u-3", name: "Omar Z." },
      refusal_reason: "Dossier incomplet.",
    });
    if (step === "accept") await create(page).click();
    else {
      await refuseDialog(page).getByLabel("Motif du refus").fill("Non.");
      await submitRefusal(page).click();
    }
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByText("Cette candidature a déjà reçu une décision.")).toBeVisible();
    await expect(page.locator("main")).toContainText("Omar Z.");
    await expect(acceptButton(page)).toHaveCount(0);
  });
}

test("BO-11 DR19 A14 a lost answer says peut-être, closing reads again and shows the decision", async ({
  page,
}) => {
  const { api } = await open(page, "logistics", `/${A_AMINE}`, { lost: 1 });
  await acceptButton(page).click();
  await create(page).click();
  await expect(acceptDialog(page).getByText(/peut-être acceptée/)).toBeVisible();
  const before = reads(api).filter((c) => c.method === "GET").length;
  await acceptDialog(page).getByRole("button", { name: "Annuler" }).click();
  await expect(page.getByRole("link", { name: "Ouvrir la fiche du livreur" })).toHaveAttribute(
    "href",
    `/fr/livreurs/${D_ACCEPTED}`,
  );
  expect(reads(api).filter((c) => c.method === "GET").length).toBe(before + 1);
});

test("BO-11 DR19 A14 a lost refusal: retrying answers alreadyDecided and the page resolves", async ({
  page,
}) => {
  const { fake } = await open(page, "logistics", `/${A_AMINE}`, { lost: 1 });
  await refuseButton(page).click();
  await refuseDialog(page).getByLabel("Motif du refus").fill("Non.");
  await submitRefusal(page).click();
  await expect(refuseDialog(page).getByText(/peut-être refusée/)).toBeVisible();
  await submitRefusal(page).click();
  await expect(page.getByText("Cette candidature a déjà reçu une décision.")).toBeVisible();
  await expect(page.locator("main")).toContainText("Refusée");
  expect(fake.state.refusals).toHaveLength(2);
});

for (const [name, reply, text] of [
  [
    "429",
    { ...errorReply(429, "TOO_MANY_ATTEMPTS"), headers: { "Retry-After": "150" } },
    "Réessayez dans 3 min.",
  ],
  ["403", errorReply(403, "ACCESS_DENIED"), "Votre rôle ne permet pas de décider"],
  [
    "busy",
    errorReply(409, "STATE_CONFLICT", [{ name: "request", reason: "busy" }]),
    "Le serveur est occupé",
  ],
  ["500", errorReply(500, "INTERNAL"), "rien n'a été fait"],
  ["504", errorReply(504, "INTERNAL"), "peut-être acceptée"],
] as const) {
  test(`BO-11 DR19 A14 a ${name} on accept is said in our words and the dialog stays`, async ({
    page,
  }) => {
    await open(page, "logistics", `/${A_AMINE}`, { accept: [reply] });
    await acceptButton(page).click();
    await create(page).click();
    await expect(acceptDialog(page)).toContainText(text);
    await expect(acceptDialog(page)).not.toContainText("SERVER TEXT");
    await expect(create(page)).toBeEnabled();
  });
}

test("BO-11 DR19 A14 an accepted application shows who decided and links to the driver; a refused one the reason", async ({
  page,
}) => {
  await open(page, "management", `/${A_WALID}`);
  await expect(page.locator("main")).toContainText("Nadia B.");
  await expect(page.getByRole("link", { name: "Ouvrir la fiche du livreur" })).toBeVisible();
  await page.goto(`/fr/livreurs/candidatures/${A_SALMA}`);
  await expect(page.locator("main")).toContainText("Pièce d'assurance illisible.");
  await expect(page.locator("main")).toContainText("Effacée après le");
});

test("BO-11 DR19 A14 an application that does not exist (or an address that is no id) is not found", async ({
  page,
}) => {
  const { api } = await open(page, "logistics", "/8b1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0aff");
  await expect(h1(page)).toHaveText("Candidature introuvable");
  await expect(page.locator("main")).toContainText("effacée");
  const before = reads(api).length;
  await page.goto("/fr/livreurs/candidatures/abc");
  await expect(h1(page)).toHaveText("Candidature introuvable");
  expect(reads(api).length).toBe(before);
});

for (const role of VIEW_ROLES) {
  test(`BO-11 DR19 A14 the ${role} reads the application and opens pieces, with no decision button`, async ({
    page,
  }) => {
    const { fake } = await open(page, role, `/${A_AMINE}`);
    await expect(page.getByText("La décision revient à la Logistique ou à l'Admin.")).toBeVisible();
    await expect(acceptButton(page)).toHaveCount(0);
    await expect(refuseButton(page)).toHaveCount(0);
    await piece(page, "CIN").click();
    await expect(page.getByRole("dialog", { name: "CIN" })).toBeVisible();
    expect(fake.state.opened).toEqual(["cin"]);
  });
}

for (const role of NO_ACCESS_ROLES) {
  test(`DR19 A14 BO-11 the ${role} gets no access on both pages, and nothing is requested`, async ({
    page,
  }) => {
    const { api } = await open(page, role);
    await expect(h1(page)).toHaveText("Accès refusé");
    await page.goto(`/fr/livreurs/candidatures/${A_AMINE}`);
    await expect(h1(page)).toHaveText("Accès refusé");
    expect(reads(api)).toEqual([]);
  });
}

test("BO-11 DR19 A14 the API's 403 is the no-access page on the list and on one application", async ({
  page,
}) => {
  await open(page, "logistics", "", {
    list: () => errorReply(403, "ACCESS_DENIED"),
    detail: errorReply(403, "ACCESS_DENIED"),
  });
  await expect(h1(page)).toHaveText("Accès refusé");
  await page.goto(`/fr/livreurs/candidatures/${A_AMINE}`);
  await expect(h1(page)).toHaveText("Accès refusé");
});

for (const locale of LOCALES.filter((l) => l.code !== "en")) {
  for (const viewport of VIEWPORTS) {
    test(`BO-11 DR19 A14 list in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await open(page, "logistics", "?etat=toutes", {}, locale.code);
      await expect(rows(page)).toHaveCount(4);
      await checkPage(page, locale);
    });

    test(`BO-11 DR19 A14 application and both dialogs in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await open(page, "logistics", `/${A_AMINE}`, {}, locale.code);
      await expect(h1(page)).toHaveText("Amine Ben Test");
      await checkPage(page, locale);
      const decision = page.getByTestId("decision");
      for (const index of [0, 1]) {
        await decision.getByRole("button").nth(index).click();
        await expect(page.getByRole("dialog")).toBeVisible();
        await checkPage(page, locale);
        await page.keyboard.press("Escape");
        await expect(page.getByRole("dialog")).toHaveCount(0);
      }
    });
  }
}

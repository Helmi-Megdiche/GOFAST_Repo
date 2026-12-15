import { expect, test, type Page } from "@playwright/test";
import { LOCALES, VIEWPORTS, alertOf, checkPage, fakeApi, me } from "./helpers";
import {
  D_NEW,
  D_SAMI,
  DEV_1,
  DRIVERS,
  READY,
  SAMI,
  Z_BARDO,
  Z_LAC,
  Z_OLD,
  driversFake,
  errorReply,
} from "./drivers-fixtures";

// 26c-6 BO-11, DR19, DR20, R302 (A12 list, A13 profile): zones, vehicle, papers and phones, against a faked /v1 (drivers-fixtures.ts).

const READ_ROLES = ["management", "operations"] as const;
const WRITE_ROLES = ["logistics", "admin"] as const;
const NO_ACCESS_ROLES = ["agent", "customer_service", "accountant", "cashier"] as const;

async function open(page: Page, role: string, id: string | null, options = {}) {
  const fake = driversFake(options);
  const api = await fakeApi(page, { me: me(role), handlers: [fake.handler] });
  await page.goto(id ? `/fr/livreurs/${id}` : "/fr/livreurs");
  return { api, fake };
}
const devicesCalls = (api: Awaited<ReturnType<typeof fakeApi>>) =>
  api.calls.filter((c) => c.path.startsWith("/v1/devices"));
const patches = (api: Awaited<ReturnType<typeof fakeApi>>) =>
  api.calls.filter((c) => c.method === "PATCH");

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`BO-11 DR19 A12 list in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const fake = driversFake();
      const api = await fakeApi(page, { me: me("logistics"), handlers: [fake.handler] });
      await page.goto(`/${locale.code}/livreurs`);
      await expect(page.locator("main h1")).toBeVisible();
      await expect(page.getByRole("link", { name: "Sami T." })).toBeVisible();
      await checkPage(page, locale);
      expect(api.unexpected).toEqual([]);
    });

    test(`BO-11 DR19 DR20 A13 profile with the form and the phones in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const fake = driversFake();
      const api = await fakeApi(page, { me: me("admin"), handlers: [fake.handler] });
      await page.goto(`/${locale.code}/livreurs/${D_SAMI}`);
      await expect(page.locator("main h1")).toHaveText("Sami T.");
      await expect(page.locator("main form")).toBeVisible();
      await expect(page.getByText("Samsung A15")).toBeVisible();
      await checkPage(page, locale);
      expect(api.unexpected).toEqual([]);
    });
  }
}

for (const role of [...READ_ROLES, ...WRITE_ROLES]) {
  test(`BO-11 DR19 the ${role} reads the list and sees every paper as the API states it (R302)`, async ({
    page,
  }) => {
    const { api } = await open(page, role, null);
    await expect(page.locator("main h1")).toHaveText("Livreurs");
    const sami = page.getByRole("row", { name: /Sami T\./ });
    await expect(sami).toContainText("+216 20 ••• 000");
    await expect(sami).not.toContainText("20 123 000");
    await expect(sami).toContainText("Moto");
    await expect(sami).toContainText("2 zones");
    await expect(sami).toContainText("À jour");
    await expect(sami).toContainText("Expirée");
    const hana = page.getByRole("row", { name: /Hana M\./ });
    await expect(hana).toContainText("Non renseignée");
    await expect(hana).toContainText("Aucune zone");
    await expect(page.getByRole("row", { name: /Youssef K\./ })).not.toContainText("Expirée");
    await expect(page.locator("main")).toContainText(
      "expirée ou manquante ne peut pas recevoir de mission",
    );
    expect(api.unexpected).toEqual([]);
  });
}

for (const role of READ_ROLES) {
  test(`BO-11 DR19 the ${role} reads a profile and gets no form, no phones and no revoke`, async ({
    page,
  }) => {
    const { api } = await open(page, role, D_SAMI);
    await expect(page.locator("main h1")).toHaveText("Sami T.");
    await expect(page.getByText("Les Berges du Lac, Tunis")).toBeVisible();
    await expect(page.locator("main")).toContainText("ne peut pas être assigné (R302)");
    await expect(page.locator("main form")).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Enregistrer|Révoquer/ })).toHaveCount(0);
    await expect(page.getByText("Samsung A15")).toHaveCount(0);
    expect(devicesCalls(api)).toEqual([]);
    expect(patches(api)).toEqual([]);
    expect(api.unexpected).toEqual([]);
  });
}

for (const role of NO_ACCESS_ROLES) {
  test(`DR19 the ${role} gets no access, and no driver is requested`, async ({ page }) => {
    const { api } = await open(page, role, null);
    await expect(page.locator("main h1")).toHaveText("Accès refusé");
    await page.goto(`/fr/livreurs/${D_SAMI}`);
    await expect(page.locator("main h1")).toHaveText("Accès refusé");
    expect(api.calls.filter((c) => c.path.startsWith("/v1/drivers"))).toEqual([]);
    expect(devicesCalls(api)).toEqual([]);
  });
}

test("BO-11 DR19 the API's 403 on the list is the no-access page", async ({ page }) => {
  const api = await fakeApi(page, {
    me: me("operations"),
    handlers: [(c) => (c.path === "/v1/drivers" ? errorReply(403, "ACCESS_DENIED") : undefined)],
  });
  await page.goto("/fr/livreurs");
  await expect(page.locator("main h1")).toHaveText("Accès refusé");
  expect(api.unexpected).toEqual([]);
});

test("BO-11 DR19 A12 list paging: next, previous, the page number, and a stale cursor starts again at page 1", async ({
  page,
}) => {
  let stale = false;
  const list = (q: URLSearchParams) => {
    const cursor = q.get("cursor");
    if (cursor === null) return { status: 200, body: { items: [SAMI], next_cursor: "cur-2" } };
    if (stale) return errorReply(400, "VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]);
    return { status: 200, body: { items: [READY], next_cursor: null } };
  };
  const { api } = await open(page, "management", null, { list });
  const next = page.getByRole("button", { name: "Suivant" });
  const previous = page.getByRole("button", { name: "Précédent" });
  await expect(page.getByRole("link", { name: "Sami T." })).toBeVisible();
  await expect(page.getByText("Page 1")).toBeVisible();
  await expect(previous).toBeDisabled();
  await next.click();
  await expect(page.getByRole("link", { name: "Youssef K." })).toBeVisible();
  await expect(page.getByRole("link", { name: "Sami T." })).toHaveCount(0);
  await expect(page.getByText("Page 2")).toBeVisible();
  await expect(next).toBeDisabled();
  expect(api.calls.filter((c) => c.path === "/v1/drivers").at(-1)?.search).toContain(
    "cursor=cur-2",
  );
  await previous.click();
  await expect(page.getByRole("link", { name: "Sami T." })).toBeVisible();
  await expect(page.getByText("Page 1")).toBeVisible();
  // The cursor expires: the API refuses it (400); Réessayer starts again at page 1.
  stale = true;
  await next.click();
  await expect(alertOf(page)).toContainText("Impossible de charger les livreurs.");
  stale = false;
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(page.getByRole("link", { name: "Sami T." })).toBeVisible();
  await expect(page.getByText("Page 1")).toBeVisible();
  await expect(previous).toBeDisabled();
});

test("BO-11 DR19 a list that does not answer says so and retries", async ({ page }) => {
  let fail = true;
  const fake = driversFake();
  await fakeApi(page, {
    me: me("management"),
    handlers: [
      (c) =>
        c.path === "/v1/drivers" && fail ? errorReply(503, "INTERNAL_ERROR") : fake.handler(c),
    ],
  });
  await page.goto("/fr/livreurs");
  await expect(alertOf(page)).toContainText("Impossible de charger les livreurs.");
  fail = false;
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(page.getByRole("link", { name: "Sami T." })).toBeVisible();
});

test("BO-11 DR19 an unknown driver is not found", async ({ page }) => {
  await open(page, "logistics", "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0dff");
  await expect(page.locator("main h1")).toHaveText("Livreur introuvable");
  await page.goto("/fr/livreurs/not-a-uuid");
  await expect(page.locator("main h1")).toHaveText("Livreur introuvable");
});

test("BO-11 DR19 the API's 403 on GET /v1/drivers/{id} is the no-access page", async ({ page }) => {
  const fake = driversFake();
  const api = await fakeApi(page, {
    me: me("logistics"),
    handlers: [
      (c) =>
        c.path === `/v1/drivers/${D_SAMI}` ? errorReply(403, "ACCESS_DENIED") : fake.handler(c),
    ],
  });
  await page.goto(`/fr/livreurs/${D_SAMI}`);
  await expect(page.locator("main h1")).toHaveText("Accès refusé");
  expect(api.unexpected).toEqual([]);
});

test("BO-11 DR19 A13 shows the full phone, reads the driver with GET /v1/drivers/{id}, never the list, and the phones with driver_id", async ({
  page,
}) => {
  const { api } = await open(page, "logistics", D_SAMI);
  await expect(page.locator("main h1")).toHaveText("Sami T.");
  await expect(page.locator("main")).toContainText("+216 20 123 000");
  await expect(page.getByRole("button", { name: "Révoquer ce téléphone" })).toBeVisible();
  const paths = api.calls.map((c) => `${c.method} ${c.path}${c.search}`);
  expect(paths).toContain(`GET /v1/drivers/${D_SAMI}`);
  expect(paths.filter((p) => p.startsWith("GET /v1/drivers?"))).toEqual([]);
  expect(devicesCalls(api).map((c) => c.search)).toEqual([`?driver_id=${D_SAMI}&limit=100`]);
});

test("BO-11 DR19 a 503 on GET /v1/drivers/{id} says so and retries", async ({ page }) => {
  let fail = true;
  const fake = driversFake();
  await fakeApi(page, {
    me: me("logistics"),
    handlers: [
      (c) =>
        c.path === `/v1/drivers/${D_SAMI}` && fail
          ? errorReply(503, "INTERNAL_ERROR")
          : fake.handler(c),
    ],
  });
  await page.goto(`/fr/livreurs/${D_SAMI}`);
  await expect(alertOf(page)).toBeVisible();
  fail = false;
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(page.locator("main h1")).toHaveText("Sami T.");
});

test("BO-11 DR19 R302 a driver never set up shows missing papers, no zone and an empty form", async ({
  page,
}) => {
  await open(page, "logistics", D_NEW, { devices: [] });
  await expect(page.locator("main")).toContainText(
    "Aucune zone : ce livreur ne peut recevoir aucune mission.",
  );
  await expect(page.locator("main")).toContainText("Non renseignée");
  await expect(page.getByLabel("Assurance valable jusqu'au")).toHaveValue("");
  await expect(page.getByLabel("Véhicule", { exact: true })).toHaveValue("");
  await expect(page.getByText("Aucun téléphone actif.")).toBeVisible();
  await expect(page.getByRole("button", { name: /Révoquer/ })).toHaveCount(0);
});

test("BO-11 DR19 a driver whose papers are up to date has no blocking notice", async ({ page }) => {
  await open(page, "management", READY.driver_id);
  await expect(page.locator("main h1")).toHaveText("Youssef K.");
  await expect(page.locator("main")).not.toContainText("R302");
});

for (const role of WRITE_ROLES) {
  test(`BO-11 DR19 the ${role} changes zones, vehicle and dates: one PATCH with the whole zones list and only what changed`, async ({
    page,
  }) => {
    const { api } = await open(page, role, D_SAMI);
    // The switched-off zone the driver still has is offered, marked, so it can be taken off.
    await expect(page.getByLabel("Zone fermée, Ariana (désactivée)")).toBeChecked();
    await page.getByLabel("Le Bardo, Tunis").check();
    await page.getByLabel("Zone fermée, Ariana (désactivée)").uncheck();
    await page.getByLabel("Véhicule", { exact: true }).selectOption("utilitaire_leger");
    await page.getByLabel("Visite technique valable jusqu'au").fill("2028-01-31");
    await page.getByRole("button", { name: "Enregistrer" }).click();
    await expect(page.getByText("Fiche enregistrée.")).toBeVisible();
    const sent = patches(api);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.path).toBe(`/v1/drivers/${D_SAMI}/profile`);
    expect(sent[0]?.body).toEqual({
      zones: expect.arrayContaining([Z_LAC, Z_BARDO]),
      vehicle_kind: "utilitaire_leger",
      inspection_until: "2028-01-31",
    });
    expect((sent[0]?.body as { zones: string[] }).zones).toHaveLength(2);
    // The screen reads the profile again: the new state of the papers is the API's.
    await expect(page.getByLabel("Véhicule", { exact: true })).toHaveValue("utilitaire_leger");
    await expect(page.locator("main")).not.toContainText("ne peut pas être assigné");
    await expect(page.getByText("Valable jusqu'au 31 janvier 2028")).toBeVisible();
    expect(api.unexpected).toEqual([]);
  });
}

test("BO-11 DR19 emptying the vehicle and a date sends null; an emptied zones list is sent as []", async ({
  page,
}) => {
  const { api } = await open(page, "logistics", D_SAMI);
  await page.getByLabel("Véhicule", { exact: true }).selectOption("");
  await page.getByLabel("Assurance valable jusqu'au").fill("");
  await page.getByLabel("Les Berges du Lac, Tunis").uncheck();
  await page.getByLabel("Zone fermée, Ariana (désactivée)").uncheck();
  await page.getByRole("button", { name: "Enregistrer" }).click();
  await expect(page.getByText("Fiche enregistrée.")).toBeVisible();
  expect(patches(api)[0]?.body).toEqual({ zones: [], vehicle_kind: null, insurance_until: null });
});

test("DR19 nothing changed: the screen says so and sends nothing", async ({ page }) => {
  const { api } = await open(page, "admin", D_SAMI);
  await page.getByRole("button", { name: "Enregistrer" }).click();
  await expect(page.getByText("Aucun changement à enregistrer.")).toBeVisible();
  expect(patches(api)).toEqual([]);
});

test("BO-11 DR19 R302 a 400 on zones is shown on the zones field, in our words, and the form keeps what was typed", async ({
  page,
}) => {
  const { api } = await open(page, "logistics", D_SAMI, {
    patch: [errorReply(400, "VALIDATION_FAILED", [{ name: "zones", reason: "notActive" }])],
  });
  await page.getByLabel("Le Bardo, Tunis").check();
  await page.getByRole("button", { name: "Enregistrer" }).click();
  const zonesError = page.locator("#zones-error");
  await expect(zonesError).toContainText("Une ou plusieurs zones ne peuvent pas être données");
  await expect(page.locator("main")).not.toContainText("SERVER TEXT");
  await expect(page.getByLabel("Le Bardo, Tunis")).toBeChecked();
  await expect(page.getByText("Fiche enregistrée.")).toHaveCount(0);
  expect(patches(api)).toHaveLength(1);
});

test("BO-11 DR19 a 400 on a date is shown on that date field", async ({ page }) => {
  await open(page, "logistics", D_SAMI, {
    patch: [errorReply(400, "VALIDATION_FAILED", [{ name: "insurance_until", reason: "invalid" }])],
  });
  await page.getByLabel("Assurance valable jusqu'au").fill("2028-02-01");
  await page.getByRole("button", { name: "Enregistrer" }).click();
  await expect(page.getByText("Date d'assurance invalide.")).toBeVisible();
  await expect(page.getByLabel("Assurance valable jusqu'au")).toHaveAttribute(
    "aria-invalid",
    "true",
  );
});

const REFUSALS = [
  {
    name: "403",
    reply: errorReply(403, "ACCESS_DENIED"),
    text: "Votre rôle ne permet pas de modifier cette fiche.",
  },
  { name: "404", reply: errorReply(404, "NOT_FOUND"), text: "Ce livreur n'existe plus." },
  {
    name: "500",
    reply: errorReply(500, "INTERNAL_ERROR"),
    text: "Le service ne répond pas : rien n'a été enregistré.",
  },
  {
    name: "400 with no field",
    reply: errorReply(400, "VALIDATION_FAILED"),
    text: "Certaines valeurs sont refusées.",
  },
] as const;
for (const refusal of REFUSALS) {
  test(`BO-11 DR19 a ${refusal.name} on save is said on screen, and the server text is never shown`, async ({
    page,
  }) => {
    const { api } = await open(page, "logistics", D_SAMI, { patch: [refusal.reply] });
    await page.getByLabel("Véhicule", { exact: true }).selectOption("voiture");
    await page.getByRole("button", { name: "Enregistrer" }).click();
    await expect(alertOf(page)).toContainText(refusal.text);
    await expect(page.locator("main")).not.toContainText("SERVER TEXT");
    await expect(page.getByText("Fiche enregistrée.")).toHaveCount(0);
    expect(patches(api)).toHaveLength(1);
  });
}

test("BO-11 DR19 a 502 on save may have been applied: it says so and retry sends the same body", async ({
  page,
}) => {
  const { api } = await open(page, "logistics", D_SAMI, {
    patch: [errorReply(502, "INTERNAL_ERROR"), { status: 200 }],
  });
  await page.getByLabel("Véhicule", { exact: true }).selectOption("voiture");
  await page.getByRole("button", { name: "Enregistrer" }).click();
  await expect(alertOf(page)).toContainText("la fiche n'est peut-être pas enregistrée");
  await expect(alertOf(page)).not.toContainText("rien n'a été enregistré");
  await page.getByRole("button", { name: "Réessayer l'enregistrement" }).click();
  await expect(page.getByText("Fiche enregistrée.")).toBeVisible();
  const sent = patches(api);
  expect(sent).toHaveLength(2);
  expect(sent[1]?.body).toEqual(sent[0]?.body);
});

test("BO-11 DR19 a busy server (409) wrote nothing: retry sends the same body, with no key", async ({
  page,
}) => {
  const { api } = await open(page, "logistics", D_SAMI, {
    patch: [
      errorReply(409, "STATE_CONFLICT", [{ name: "request", reason: "busy" }]),
      { status: 200 },
    ],
  });
  await page.getByLabel("Véhicule", { exact: true }).selectOption("voiture");
  await page.getByRole("button", { name: "Enregistrer" }).click();
  await expect(alertOf(page)).toContainText("Le serveur est occupé : rien n'a été enregistré.");
  await page.getByRole("button", { name: "Réessayer l'enregistrement" }).click();
  await expect(page.getByText("Fiche enregistrée.")).toBeVisible();
  const sent = patches(api);
  expect(sent).toHaveLength(2);
  expect(sent[1]?.body).toEqual(sent[0]?.body);
  expect(sent[0]?.body).toEqual({ vehicle_kind: "voiture" });
  // Replay is by state (x-replay: state): neither call carries an Idempotency-Key.
  for (const call of sent) expect(call.headers["idempotency-key"]).toBeUndefined();
});

test("BO-11 DR19 a busy server: after an edit the retry is gone and the new body is checked again", async ({
  page,
}) => {
  const { api } = await open(page, "logistics", D_SAMI, {
    patch: [
      errorReply(409, "STATE_CONFLICT", [{ name: "request", reason: "busy" }]),
      { status: 200 },
    ],
  });
  await page.getByLabel("Véhicule", { exact: true }).selectOption("voiture");
  await page.getByRole("button", { name: "Enregistrer" }).click();
  await expect(page.getByRole("button", { name: "Réessayer l'enregistrement" })).toBeVisible();
  await page.getByLabel("Véhicule", { exact: true }).selectOption("scooter");
  await expect(page.getByRole("button", { name: "Réessayer l'enregistrement" })).toHaveCount(0);
  await page.getByRole("button", { name: "Enregistrer" }).click();
  await expect(page.getByText("Fiche enregistrée.")).toBeVisible();
  expect(patches(api).map((c) => c.body)).toEqual([
    { vehicle_kind: "voiture" },
    { vehicle_kind: "scooter" },
  ]);
});

test("BO-11 DR19 a date typed in part is refused on its field and nothing is sent; only an emptied date goes as null", async ({
  page,
}) => {
  const { api } = await open(page, "logistics", D_SAMI);
  const insurance = page.getByLabel("Assurance valable jusqu'au");
  // Take out the first segment only: the value reads "" but the field is not empty.
  await insurance.focus();
  await page.keyboard.press("Backspace");
  expect(await insurance.evaluate((el: HTMLInputElement) => el.validity.badInput)).toBe(true);
  await page.getByRole("button", { name: "Enregistrer" }).click();
  await expect(page.getByText("Date incomplète")).toBeVisible();
  await expect(insurance).toHaveAttribute("aria-invalid", "true");
  expect(patches(api)).toEqual([]);
  // Typing it again clears the error and the form sends what was typed.
  await insurance.fill("2028-02-01");
  await expect(page.getByText("Date incomplète")).toHaveCount(0);
  await page.getByRole("button", { name: "Enregistrer" }).click();
  await expect(page.getByText("Fiche enregistrée.")).toBeVisible();
  expect(patches(api).map((c) => c.body)).toEqual([{ insurance_until: "2028-02-01" }]);
});

test("BO-11 DR19 DR20 after a save the notice takes the focus, and the next edit clears it", async ({
  page,
}) => {
  await open(page, "logistics", D_SAMI);
  await page.getByLabel("Véhicule", { exact: true }).selectOption("voiture");
  await page.getByRole("button", { name: "Enregistrer" }).click();
  const notice = page.getByText("Fiche enregistrée.");
  await expect(notice).toBeVisible();
  await expect(
    page.locator("[tabindex='-1']").filter({ hasText: "Fiche enregistrée." }),
  ).toBeFocused();
  await page.getByLabel("Véhicule", { exact: true }).selectOption("moto");
  await expect(notice).toHaveCount(0);
});

test("BO-11 DR19 the zones that cannot be read are said, and the form is not offered with a guess", async ({
  page,
}) => {
  await open(page, "logistics", D_SAMI, { zones: errorReply(503, "INTERNAL_ERROR") });
  await expect(alertOf(page)).toContainText("Impossible de charger les zones.");
  await expect(page.locator("main form")).toHaveCount(0);
});

for (const role of WRITE_ROLES) {
  test(`DR20 the ${role} revokes a phone after a confirmation that says the driver goes off duty`, async ({
    page,
  }) => {
    const { api, fake } = await open(page, role, D_SAMI);
    await expect(page.getByText("Samsung A15")).toBeVisible();
    // Only this driver's phones are listed.
    await expect(page.getByText("Autre")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Hors service" })).toHaveCount(0);
    await page.getByRole("button", { name: "Révoquer ce téléphone" }).click();
    await expect(page.getByText(/le livreur passera hors service/)).toBeVisible();
    // Nothing is sent until the confirmation.
    expect(api.calls.filter((c) => c.method === "DELETE")).toEqual([]);
    await page.getByRole("button", { name: "Oui, révoquer" }).click();
    await expect(page.getByText("Téléphone révoqué. Le livreur est hors service.")).toBeVisible();
    await expect(
      page.locator("[tabindex='-1']").filter({ hasText: "Téléphone révoqué." }),
    ).toBeFocused();
    expect(fake.state.revokes).toEqual([DEV_1]);
    await expect(page.getByText("Aucun téléphone actif.")).toBeVisible();
    await expect(page.getByText("Hors service").first()).toBeVisible();
    expect(api.unexpected).toEqual([]);
  });
}

test("DR20 Escape or Annuler closes the confirmation and revokes nothing", async ({ page }) => {
  const { api } = await open(page, "logistics", D_SAMI);
  await page.getByRole("button", { name: "Révoquer ce téléphone" }).click();
  await expect(page.getByRole("button", { name: "Annuler" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByText("Révoquer ce téléphone ?")).toHaveCount(0);
  // The focus goes back to the button that opened the confirmation.
  await expect(page.getByRole("button", { name: "Révoquer ce téléphone" })).toBeFocused();
  await page.getByRole("button", { name: "Révoquer ce téléphone" }).click();
  await page.getByRole("button", { name: "Annuler" }).click();
  await expect(page.getByText("Révoquer ce téléphone ?")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Révoquer ce téléphone" })).toBeFocused();
  expect(api.calls.filter((c) => c.method === "DELETE")).toEqual([]);
});

test("DR20 a 403 on revoke is said and the phone stays", async ({ page }) => {
  await open(page, "logistics", D_SAMI, { revoke: [errorReply(403, "ACCESS_DENIED")] });
  await page.getByRole("button", { name: "Révoquer ce téléphone" }).click();
  await page.getByRole("button", { name: "Oui, révoquer" }).click();
  await expect(alertOf(page)).toContainText("Votre rôle ne permet pas de révoquer un téléphone.");
  await expect(page.getByText("Samsung A15")).toBeVisible();
});

test("DR20 a 404 on revoke says the phone is gone and refreshes the list", async ({ page }) => {
  const { fake } = await open(page, "admin", D_SAMI, { revoke: [errorReply(404, "NOT_FOUND")] });
  await page.getByRole("button", { name: "Révoquer ce téléphone" }).click();
  // Another session removed the phone meanwhile.
  fake.state.devices.splice(0, 1);
  await page.getByRole("button", { name: "Oui, révoquer" }).click();
  await expect(page.getByText("Ce téléphone n'existe plus.")).toBeVisible();
  await expect(page.getByText("Aucun téléphone actif.")).toBeVisible();
});

test("DR20 a 500 on revoke says nothing changed", async ({ page }) => {
  await open(page, "logistics", D_SAMI, { revoke: [errorReply(500, "INTERNAL_ERROR")] });
  await page.getByRole("button", { name: "Révoquer ce téléphone" }).click();
  await page.getByRole("button", { name: "Oui, révoquer" }).click();
  await expect(alertOf(page)).toContainText("Le service ne répond pas : rien n'a changé.");
  await expect(page.getByText("Samsung A15")).toBeVisible();
});

test("DR20 a 504 on revoke may have been applied: it says so and retry sends the same call", async ({
  page,
}) => {
  const { fake } = await open(page, "logistics", D_SAMI, {
    revoke: [errorReply(504, "INTERNAL_ERROR"), { status: 204 }],
  });
  await page.getByRole("button", { name: "Révoquer ce téléphone" }).click();
  await page.getByRole("button", { name: "Oui, révoquer" }).click();
  await expect(alertOf(page)).toContainText("le téléphone n'est peut-être pas révoqué");
  await expect(alertOf(page)).not.toContainText("rien n'a changé");
  await page.getByRole("alert").getByRole("button", { name: "Réessayer" }).click();
  await expect(page.getByText("Téléphone révoqué. Le livreur est hors service.")).toBeVisible();
  expect(fake.state.revokes).toEqual([DEV_1, DEV_1]);
});

test("DR20 a busy server (409) on revoke: retry sends the same call", async ({ page }) => {
  const { api, fake } = await open(page, "logistics", D_SAMI, {
    revoke: [
      errorReply(409, "STATE_CONFLICT", [{ name: "request", reason: "busy" }]),
      { status: 204 },
    ],
  });
  await page.getByRole("button", { name: "Révoquer ce téléphone" }).click();
  await page.getByRole("button", { name: "Oui, révoquer" }).click();
  await expect(alertOf(page)).toContainText("Le serveur est occupé : rien n'a changé.");
  await page.getByRole("alert").getByRole("button", { name: "Réessayer" }).click();
  await expect(page.getByText("Téléphone révoqué. Le livreur est hors service.")).toBeVisible();
  expect(fake.state.revokes).toEqual([DEV_1, DEV_1]);
  expect(api.calls.filter((c) => c.method === "DELETE")).toHaveLength(2);
});

test("DR20 phones that cannot be read are said, with a retry, and the profile stays", async ({
  page,
}) => {
  await open(page, "logistics", D_SAMI, { devices: errorReply(503, "INTERNAL_ERROR") });
  await expect(page.getByText("Impossible de charger les téléphones.")).toBeVisible();
  await expect(page.locator("main h1")).toHaveText("Sami T.");
});

test("BO-11 the drivers screen replaces the placeholder in the sidebar route", async ({ page }) => {
  await open(page, "operations", null);
  await expect(page.getByText("Cet écran arrive bientôt")).toHaveCount(0);
  await expect(page.getByRole("table")).toBeVisible();
  expect(DRIVERS.length).toBe(3);
  expect(SAMI.zones).toContain(Z_OLD);
});

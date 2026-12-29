import { expect, test, type Locator, type Page, type WebSocketRoute } from "@playwright/test";
import { messages } from "@fastgo/i18n";
import { pressBack } from "./back";
import { LOCALES, VIEWPORTS, alertOf, checkPage, fakeApi, me } from "./helpers";
import {
  CASH,
  D_CREATED,
  D_NEW,
  D_SAMI,
  DEVICE,
  DEV_1,
  DRIVERS,
  LONG_WORD,
  NEWBIE,
  PERFORMANCE,
  RATINGS,
  READY,
  REGISTRATION_UNTIL,
  SAMI,
  Z_BARDO,
  Z_LAC,
  Z_OLD,
  driversFake,
  errorReply,
  planningOf,
  withDates,
  CLOSED_AT,
  GONE,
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
    await expect(page.locator("main")).toContainText("ne peut pas être assigné.");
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
  await expect(page.getByLabel("Permis valable jusqu'au")).toHaveValue("");
  // GES-03: without a vehicle no mission, and the way to the fleet.
  await expect(page.locator("main")).toContainText(
    "Aucun véhicule : ce livreur ne peut recevoir aucune mission tant qu'un véhicule ne lui est pas donné.",
  );
  await expect(page.getByRole("link", { name: "Ouvrir la flotte" })).toHaveAttribute(
    "href",
    "/fr/flotte",
  );
  await expect(page.getByText("Aucun téléphone actif.")).toBeVisible();
  await expect(page.getByRole("button", { name: /Révoquer/ })).toHaveCount(0);
});

test("BO-11 DR19 a driver whose papers are up to date has no blocking notice", async ({ page }) => {
  await open(page, "management", READY.driver_id);
  await expect(page.locator("main h1")).toHaveText("Youssef K.");
  await expect(page.locator("main")).not.toContainText("ne peut pas être assigné");
});

for (const role of WRITE_ROLES) {
  test(`BO-11 DR19 the ${role} changes zones and the licence: one PATCH with the whole zones list and only what changed`, async ({
    page,
  }) => {
    const { api } = await open(page, role, D_SAMI);
    // The switched-off zone the driver still has is offered, marked, so it can be taken off.
    await expect(page.getByLabel("Zone fermée, Ariana (désactivée)")).toBeChecked();
    await page.getByLabel("Le Bardo, Tunis").check();
    await page.getByLabel("Zone fermée, Ariana (désactivée)").uncheck();
    // GES-03: the kind and the papers of the vehicle are changed on the vehicle (A27), not here.
    await expect(page.getByLabel("Véhicule", { exact: true })).toHaveCount(0);
    await expect(page.getByLabel(/Assurance|Visite technique/)).toHaveCount(0);
    await page.getByLabel("Permis valable jusqu'au").fill("2028-01-31");
    await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(page.getByText("Fiche enregistrée.")).toBeVisible();
    const sent = patches(api);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.path).toBe(`/v1/drivers/${D_SAMI}/profile`);
    expect(sent[0]?.body).toEqual({
      zones: expect.arrayContaining([Z_LAC, Z_BARDO]),
      licence_until: "2028-01-31",
    });
    expect((sent[0]?.body as { zones: string[] }).zones).toHaveLength(2);
    // The screen reads the profile again: the new state of the papers is the API's.
    await expect(page.getByLabel("Permis valable jusqu'au")).toHaveValue("2028-01-31");
    await expect(page.getByText("Valable jusqu'au 31 janvier 2028")).toBeVisible();
    expect(api.unexpected).toEqual([]);
  });
}

test("BO-11 DR19 emptying the licence sends null; an emptied zones list is sent as []", async ({
  page,
}) => {
  const { api } = await open(page, "logistics", D_SAMI);
  await page.getByLabel("Permis valable jusqu'au").fill("");
  await page.getByLabel("Les Berges du Lac, Tunis").uncheck();
  await page.getByLabel("Zone fermée, Ariana (désactivée)").uncheck();
  await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(page.getByText("Fiche enregistrée.")).toBeVisible();
  expect(patches(api)[0]?.body).toEqual({ zones: [], licence_until: null });
});

test("DR19 nothing changed: the screen says so and sends nothing", async ({ page }) => {
  const { api } = await open(page, "admin", D_SAMI);
  await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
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
  await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
  const zonesError = page.locator("#zones-error");
  await expect(zonesError).toContainText("Une ou plusieurs zones ne peuvent pas être données");
  await expect(page.locator("main")).not.toContainText("SERVER TEXT");
  await expect(page.getByLabel("Le Bardo, Tunis")).toBeChecked();
  await expect(page.getByText("Fiche enregistrée.")).toHaveCount(0);
  expect(patches(api)).toHaveLength(1);
});

test("BO-11 DR19 a 400 on a date is shown on that date field", async ({ page }) => {
  await open(page, "logistics", D_SAMI, {
    patch: [errorReply(400, "VALIDATION_FAILED", [{ name: "licence_until", reason: "invalid" }])],
  });
  await page.getByLabel("Permis valable jusqu'au").fill("2028-02-01");
  await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(page.getByText("Date de permis invalide.")).toBeVisible();
  await expect(page.getByLabel("Permis valable jusqu'au")).toHaveAttribute("aria-invalid", "true");
});

test("BO-11 DR19 a save whose answer is lost may be applied: the old date and zones put back are sent, not called unchanged", async ({
  page,
}) => {
  const { api } = await open(page, "logistics", D_SAMI, {
    patch: [errorReply(504, "INTERNAL_ERROR"), errorReply(504, "INTERNAL_ERROR"), { status: 200 }],
  });
  const licence = page.getByLabel("Permis valable jusqu'au");
  const bardo = page.getByLabel("Le Bardo, Tunis");
  const save = page.getByRole("button", { name: "Enregistrer", exact: true });
  const before = await licence.inputValue();
  await licence.fill("2028-02-01");
  await save.click();
  await expect(alertOf(page)).toBeVisible();
  await licence.fill(before);
  await bardo.click();
  await save.click();
  await expect.poll(() => patches(api).length).toBe(2);
  await expect(save).toBeEnabled();
  await bardo.click();
  await save.click();
  await expect(page.getByText("Fiche enregistrée.")).toBeVisible();
  const bodies = patches(api).map((c) => c.body as { licence_until: string; zones?: string[] });
  expect(bodies.map((b) => b.licence_until)).toEqual(["2028-02-01", before, before]);
  expect(bodies[1]!.zones).not.toEqual(bodies[2]!.zones);
  expect(bodies[2]!.zones).toBeDefined();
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
    await page.getByLabel("Permis valable jusqu'au").fill("2030-01-01");
    await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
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
  await page.getByLabel("Permis valable jusqu'au").fill("2030-01-01");
  await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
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
  await page.getByLabel("Permis valable jusqu'au").fill("2030-01-01");
  await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(alertOf(page)).toContainText("Le serveur est occupé : rien n'a été enregistré.");
  await page.getByRole("button", { name: "Réessayer l'enregistrement" }).click();
  await expect(page.getByText("Fiche enregistrée.")).toBeVisible();
  const sent = patches(api);
  expect(sent).toHaveLength(2);
  expect(sent[1]?.body).toEqual(sent[0]?.body);
  expect(sent[0]?.body).toEqual({ licence_until: "2030-01-01" });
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
  await page.getByLabel("Permis valable jusqu'au").fill("2030-01-01");
  await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(page.getByRole("button", { name: "Réessayer l'enregistrement" })).toBeVisible();
  await page.getByLabel("Permis valable jusqu'au").fill("2031-01-01");
  await expect(page.getByRole("button", { name: "Réessayer l'enregistrement" })).toHaveCount(0);
  await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(page.getByText("Fiche enregistrée.")).toBeVisible();
  expect(patches(api).map((c) => c.body)).toEqual([
    { licence_until: "2030-01-01" },
    { licence_until: "2031-01-01" },
  ]);
});

test("BO-11 DR19 a date typed in part is refused on its field and nothing is sent; only an emptied date goes as null", async ({
  page,
}) => {
  const { api } = await open(page, "logistics", D_SAMI);
  const licence = page.getByLabel("Permis valable jusqu'au");
  // Take out the first segment only: the value reads "" but the field is not empty.
  await licence.focus();
  await page.keyboard.press("Backspace");
  expect(await licence.evaluate((el: HTMLInputElement) => el.validity.badInput)).toBe(true);
  await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(page.getByText("Date incomplète")).toBeVisible();
  await expect(licence).toHaveAttribute("aria-invalid", "true");
  expect(patches(api)).toEqual([]);
  // Typing it again clears the error and the form sends what was typed.
  await licence.fill("2028-02-01");
  await expect(page.getByText("Date incomplète")).toHaveCount(0);
  await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(page.getByText("Fiche enregistrée.")).toBeVisible();
  expect(patches(api).map((c) => c.body)).toEqual([{ licence_until: "2028-02-01" }]);
});

test("BO-11 DR19 DR20 after a save the notice takes the focus, and the next edit clears it", async ({
  page,
}) => {
  await open(page, "logistics", D_SAMI);
  await page.getByLabel("Permis valable jusqu'au").fill("2030-01-01");
  await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
  const notice = page.getByText("Fiche enregistrée.");
  await expect(notice).toBeVisible();
  await expect(
    page.locator("[tabindex='-1']").filter({ hasText: "Fiche enregistrée." }),
  ).toBeFocused();
  await page.getByLabel("Le Bardo, Tunis").check();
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
    await expect(page.getByRole("button", { name: "Oui, révoquer" })).toHaveClass(/border-danger/);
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

// RA1 BO-11 LIV-01 DR19 DR20: a new driver from A12, the registration of the driver's phone from A13.

const posts = (api: Awaited<ReturnType<typeof fakeApi>>) =>
  api.calls.filter((c) => c.method === "POST" && c.path.startsWith("/v1/drivers"));
const addButton = (page: Page) => page.getByRole("button", { name: "Ajouter", exact: true });
const dialogOf = (page: Page) => page.getByRole("dialog");
async function fillDriver(page: Page, name = "Karim B.", phone = "22 333 444") {
  await addButton(page).click();
  await dialogOf(page).getByLabel("Nom").fill(name);
  await dialogOf(page).getByLabel("Téléphone").fill(phone);
}
const createButton = (page: Page) =>
  dialogOf(page).getByRole("button", { name: "Créer le compte" });
const registerButton = (page: Page) =>
  page.getByRole("button", { name: "Enregistrer le téléphone" });
const openButton = (page: Page) => page.getByRole("button", { name: "Ouvrir l'enregistrement" });
const numberField = (page: Page) => page.getByLabel("Numéro du téléphone");
const waiting = (page: Page) => page.getByText(/En attente du premier lancement/);
/** The default fake gives the driver D_NEW a phone: these tests start without one. */
const NO_PHONE = { devices: [DEVICE] };
const NEW_WAITING = { ...NEWBIE, phone_registration_until: REGISTRATION_UNTIL };

for (const role of WRITE_ROLES) {
  test(`BO-11 DR19 A12 the ${role} creates a driver and lands on the driver's page`, async ({
    page,
  }) => {
    const { api, fake } = await open(page, role, null);
    await fillDriver(page, "  Karim B. ", "0021622333444");
    await createButton(page).click();
    await expect(page).toHaveURL(new RegExp(`/fr/livreurs/${D_CREATED}$`));
    await expect(page.locator("main h1")).toHaveText("Karim B.");
    await expect(registerButton(page)).toBeVisible();
    expect(fake.state.creates).toEqual([{ name: "Karim B.", phone: "+21622333444" }]);
    expect(api.unexpected).toEqual([]);
  });
}

for (const role of READ_ROLES) {
  test(`BO-11 DR19 A12 the ${role} reads the list and has no add button`, async ({ page }) => {
    await open(page, role, null);
    await expect(page.getByRole("table")).toBeVisible();
    await expect(addButton(page)).toHaveCount(0);
  });
}

test("BO-11 DR19 A12 an empty name and a wrong number are said on their fields and nothing is sent", async ({
  page,
}) => {
  const { api } = await open(page, "logistics", null);
  await fillDriver(page, " ", "1234");
  await createButton(page).click();
  await expect(dialogOf(page)).toContainText("Saisissez le nom du livreur.");
  await expect(dialogOf(page)).toContainText("Numéro invalide.");
  expect(posts(api)).toEqual([]);
});

const CREATE_REFUSALS = [
  [
    errorReply(422, "RULE_REFUSED", [{ name: "phone", reason: "phoneTaken" }]),
    "Un compte existe déjà avec ce numéro",
  ],
  [
    errorReply(400, "VALIDATION_FAILED", [{ name: "name", reason: "invalid" }]),
    "Ce nom n'est pas accepté.",
  ],
  [
    errorReply(400, "VALIDATION_FAILED", [{ name: "phone", reason: "invalid" }]),
    "Ce numéro n'est pas accepté.",
  ],
  [errorReply(403, "ACCESS_DENIED"), "Votre rôle ne permet pas d'ajouter un livreur."],
  [
    { ...errorReply(429, "TOO_MANY_ATTEMPTS"), headers: { "Retry-After": "600" } },
    "Réessayez dans 10 min.",
  ],
  [
    errorReply(409, "STATE_CONFLICT", [{ name: "request", reason: "busy" }]),
    "rien n'a été créé. Réessayez.",
  ],
  [errorReply(503, "INTERNAL_ERROR"), "Le service ne répond pas : rien n'a été créé."],
  [errorReply(504, "INTERNAL_ERROR"), "le livreur est peut-être créé. Vérifiez la liste"],
] as const;

for (const [reply, text] of CREATE_REFUSALS) {
  test(`BO-11 DR19 A12 a ${reply.status} on create says: ${text}`, async ({ page }) => {
    const { fake } = await open(page, "logistics", null, { create: [reply] });
    await fillDriver(page);
    await createButton(page).click();
    await expect(dialogOf(page)).toContainText(text);
    await expect(dialogOf(page)).not.toContainText("SERVER TEXT");
    await expect(dialogOf(page).getByLabel("Nom")).toHaveValue("Karim B.");
    expect(fake.state.creates).toHaveLength(1);
  });
}

test("BO-11 DR19 A12 an unsure create reads the list again when the dialog closes; a cut is unsure", async ({
  page,
}) => {
  const { api } = await open(page, "admin", null);
  await page.route("**/v1/drivers", (route) =>
    route.request().method() === "POST" ? route.abort() : route.fallback(),
  );
  await fillDriver(page);
  await createButton(page).click();
  await expect(dialogOf(page)).toContainText("le livreur est peut-être créé");
  const reads = () =>
    api.calls.filter((c) => c.method === "GET" && c.path === "/v1/drivers").length;
  const before = reads();
  await dialogOf(page).getByRole("button", { name: "Annuler" }).click();
  await expect.poll(reads).toBeGreaterThan(before);
});

test("BO-11 DR19 A13 a driver with a phone has no register button", async ({ page }) => {
  await open(page, "logistics", D_SAMI);
  await expect(page.getByText("Samsung A15")).toBeVisible();
  await expect(registerButton(page)).toHaveCount(0);
});

test("BO-11 LIV-01 DR19 A13 registers a phone: number prefilled and editable, then the waiting state with the date from the API", async ({
  page,
}) => {
  const { api, fake } = await open(page, "logistics", D_NEW, NO_PHONE);
  await expect(page.getByText("Aucun téléphone actif.")).toBeVisible();
  await registerButton(page).click();
  await expect(numberField(page)).toHaveValue("+216 50 123 456");
  await expect(page.getByText(/Le livreur ouvre l'application/)).toBeVisible();
  await numberField(page).fill("22 333 444");
  await openButton(page).click();
  const notice = page.locator("[tabindex='-1']").filter({ hasText: "Enregistrement ouvert." });
  await expect(notice).toBeFocused();
  // 2026-12-25T10:00Z is 11:00 in Tunis.
  await expect(waiting(page)).toContainText("25");
  await expect(waiting(page)).toContainText("11");
  await expect(page.getByRole("button", { name: "Recommencer l'enregistrement" })).toBeVisible();
  await expect(page.locator("main")).toContainText("+216 22 333 444");
  expect(fake.state.registrations).toEqual([{ phone: "+21622333444" }]);
  expect(api.unexpected).toEqual([]);
});

test("BO-11 DR19 A13 a registration already open can be started again", async ({ page }) => {
  const { fake } = await open(page, "admin", D_NEW, { drivers: [NEW_WAITING], ...NO_PHONE });
  await expect(waiting(page)).toBeVisible();
  await page.getByRole("button", { name: "Recommencer l'enregistrement" }).click();
  await openButton(page).click();
  await expect(page.getByText("Enregistrement ouvert.")).toBeVisible();
  expect(fake.state.registrations).toEqual([{ phone: "+21650123456" }]);
});

test("BO-11 DR19 A13 Escape closes the form, gives the focus back and sends nothing", async ({
  page,
}) => {
  const { api } = await open(page, "logistics", D_NEW, NO_PHONE);
  await registerButton(page).click();
  await expect(numberField(page)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(numberField(page)).toHaveCount(0);
  await expect(registerButton(page)).toBeFocused();
  expect(posts(api)).toEqual([]);
});

test("BO-11 DR19 DR20 A13 a 409 activePhone says to revoke first and reads the phones again", async ({
  page,
}) => {
  const { fake } = await open(page, "logistics", D_NEW, {
    ...NO_PHONE,
    register: [errorReply(409, "STATE_CONFLICT", [{ name: "phone", reason: "activePhone" }])],
  });
  await registerButton(page).click();
  // Another session enrolled a phone meanwhile.
  fake.state.devices.push({
    ...DEVICE,
    id: "9c1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0f03",
    driver_id: D_NEW,
    label: "Itel A70",
  });
  await openButton(page).click();
  await expect(page.getByText("Révoquez-le d'abord.")).toBeVisible();
  await expect(page.getByText("Itel A70")).toBeVisible();
  await expect(registerButton(page)).toHaveCount(0);
});

const REGISTER_REFUSALS = [
  [
    errorReply(422, "RULE_REFUSED", [{ name: "phone", reason: "phoneTaken" }]),
    "Un autre compte utilise déjà ce numéro.",
  ],
  [
    errorReply(400, "VALIDATION_FAILED", [{ name: "phone", reason: "invalid" }]),
    "Ce numéro n'est pas accepté.",
  ],
  [errorReply(403, "ACCESS_DENIED"), "Votre rôle ne permet pas d'enregistrer un téléphone."],
  [errorReply(404, "NOT_FOUND"), "Ce livreur n'existe plus."],
  [
    { ...errorReply(429, "TOO_MANY_ATTEMPTS"), headers: { "Retry-After": "90" } },
    "Réessayez dans 2 min.",
  ],
  [
    errorReply(409, "STATE_CONFLICT", [{ name: "request", reason: "busy" }]),
    "Le serveur est occupé : rien n'a changé.",
  ],
  [errorReply(503, "INTERNAL_ERROR"), "Le service ne répond pas : rien n'a changé."],
  [errorReply(502, "INTERNAL_ERROR"), "l'enregistrement est peut-être ouvert. Réessayez"],
] as const;

for (const [reply, text] of REGISTER_REFUSALS) {
  test(`BO-11 DR19 A13 a ${reply.status} on the registration says: ${text}`, async ({ page }) => {
    await open(page, "logistics", D_NEW, { ...NO_PHONE, register: [reply] });
    await registerButton(page).click();
    await openButton(page).click();
    await expect(page.locator("main")).toContainText(text);
    await expect(page.locator("main")).not.toContainText("SERVER TEXT");
    await expect(numberField(page)).toHaveValue("+216 50 123 456");
  });
}

test("BO-11 DR19 DR20 A13 after a revoke the phone can be registered again", async ({ page }) => {
  const { fake } = await open(page, "logistics", D_SAMI);
  await page.getByRole("button", { name: "Révoquer ce téléphone" }).click();
  await page.getByRole("button", { name: "Oui, révoquer" }).click();
  await expect(page.getByText("Téléphone révoqué.")).toBeVisible();
  await registerButton(page).click();
  await openButton(page).click();
  await expect(waiting(page)).toBeVisible();
  expect(fake.state.registrations).toEqual([{ phone: "+21620123000" }]);
});

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`BO-11 DR19 A12 dialog and A13 form and waiting state in ${locale.code} at ${viewport.width}px: no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const fake = driversFake({ drivers: [NEW_WAITING], ...NO_PHONE });
      const api = await fakeApi(page, { me: me("admin"), handlers: [fake.handler] });
      await page.goto(`/${locale.code}/livreurs`);
      await expect(page.getByRole("table")).toBeVisible();
      await page.locator("main button").first().click();
      await expect(page.getByRole("dialog")).toBeVisible();
      await checkPage(page, locale);
      await page.goto(`/${locale.code}/livreurs/${D_NEW}`);
      await expect(
        page.locator("main section[aria-labelledby='devices-title'] button").first(),
      ).toBeVisible();
      await checkPage(page, locale);
      await page.locator("main section[aria-labelledby='devices-title'] button").first().click();
      await expect(page.locator("main input[type='tel']")).toBeVisible();
      await checkPage(page, locale);
      expect(api.unexpected).toEqual([]);
    });
  }
}

// RB4: the tiles, the documents and the cash card of A13, and the papers of A12 (BO-11, DR19, DR27).

const cardOf = (page: Page, title: string) =>
  page.locator(`main section[aria-labelledby="${title}"]`);
const documents = (page: Page) => cardOf(page, "documents-title");
const cashCard = (page: Page) => cardOf(page, "cash-title");
const activity = (page: Page) => page.getByTestId("driver-activity");
const paperRow = (page: Page, paper: string) =>
  documents(page).locator(`li[data-paper="${paper}"]`);
const calls = (api: Awaited<ReturnType<typeof fakeApi>>, end: string) =>
  api.calls.filter((c) => c.path.endsWith(end));

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`BO-11 DR19 DR27 A13 tiles, documents and cash in ${locale.code} at ${viewport.width}px: no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const fake = driversFake({
        drivers: [withDates(SAMI, { inspection_until: "2027-01-12", licence_until: "2026-12-01" })],
        cash: [
          {
            status: 200,
            body: {
              ...CASH,
              late: true,
              gaps: { sessions: 2, missing_millimes: 12_500, extra_millimes: 3_000 },
            },
          },
        ],
      });
      const api = await fakeApi(page, { me: me("logistics"), handlers: [fake.handler] });
      await page.goto(`/${locale.code}/livreurs/${D_SAMI}`);
      await expect(cashCard(page).getByRole("meter")).toHaveCount(2);
      await expect(activity(page)).toContainText("214");
      await expect(page.locator("main form")).toBeVisible();
      await checkPage(page, locale);
      expect(api.unexpected).toEqual([]);
    });
  }
}

test("BO-11 DR19 A13 tiles: missions, success and on-time, rounded down, with the period", async ({
  page,
}) => {
  const { api } = await open(page, "logistics", D_SAMI);
  const tiles = activity(page);
  await expect(tiles).toContainText("Courses 30 j");
  await expect(tiles).toContainText("214");
  await expect(tiles).toContainText("97 %");
  await expect(tiles).toContainText("208 réussies sur 214");
  await expect(tiles).toContainText("92 %");
  await expect(tiles).toContainText("166 livraisons sur 180 à l'heure");
  await expect(tiles).toContainText("16 novembre 2026");
  await expect(tiles).toContainText("15 décembre 2026");
  expect(calls(api, "/performance")).toHaveLength(1);
});

test("BO-11 DR19 A13 99,6 % is 99 %, never 100 %", async ({ page }) => {
  await open(page, "logistics", D_SAMI, {
    performance: [
      {
        status: 200,
        body: {
          ...PERFORMANCE,
          missions: 250,
          succeeded: 249,
          deliveries_timed: 0,
          deliveries_on_time: 0,
        },
      },
    ],
  });
  await expect(activity(page)).toContainText("99 %");
  await expect(activity(page)).not.toContainText("100 %");
  await expect(activity(page)).toContainText("Aucune livraison avec un délai promis");
});

test("BO-11 DR19 A13 with no mission the rates are a dash and a sentence, never 0 % or NaN", async ({
  page,
}) => {
  const none = { missions: 0, succeeded: 0, deliveries_timed: 0, deliveries_on_time: 0 };
  await open(page, "logistics", D_SAMI, {
    performance: [{ status: 200, body: { ...PERFORMANCE, ...none } }],
  });
  await expect(activity(page)).toContainText("Aucune course terminée sur la période");
  await expect(activity(page)).toContainText("Aucune livraison avec un délai promis");
  await expect(activity(page)).toContainText("–");
  await expect(activity(page)).not.toContainText("%");
  await expect(activity(page)).not.toContainText("NaN");
});

test("BO-11 DR19 A13 a 503 on the figures says so and retries while the page stays", async ({
  page,
}) => {
  await open(page, "logistics", D_SAMI, {
    performance: [errorReply(503, "INTERNAL_ERROR"), { status: 200, body: PERFORMANCE }],
  });
  await expect(activity(page)).toContainText("Impossible de charger l'activité");
  await expect(documents(page)).toBeVisible();
  await expect(cashCard(page).getByRole("meter")).toHaveCount(2);
  await expect(page.locator("main form")).toBeVisible();
  await activity(page).getByRole("button", { name: "Réessayer" }).click();
  await expect(activity(page)).toContainText("214");
});

test("BO-11 DR19 A13 documents: each paper with its date and one badge, as the API states it", async ({
  page,
}) => {
  await open(page, "logistics", D_SAMI, {
    drivers: [
      withDates(SAMI, {
        licence_until: "2029-03-20",
        insurance_until: "2026-11-30",
        inspection_until: "2027-01-12",
      }),
    ],
  });
  await expect(paperRow(page, "licence")).toContainText("Permis");
  await expect(paperRow(page, "licence")).toContainText("À jour");
  await expect(paperRow(page, "licence")).toContainText("20 mars 2029");
  await expect(paperRow(page, "insurance")).toContainText("Expirée");
  await expect(paperRow(page, "inspection")).toContainText("Expire dans 28 j");
  await expect(paperRow(page, "inspection")).not.toContainText("À jour");
  // GES-03: the insurance and the inspection are the vehicle's, named and linked.
  await expect(page.getByRole("link", { name: "Moto Sym · 123 TU 4567" })).toHaveAttribute(
    "href",
    `/fr/flotte/${SAMI.vehicle!.id}`,
  );
});

test("BO-11 DR19 A13 a paper ending today says so; a licence expired or missing never blocks", async ({
  page,
}) => {
  await open(page, "logistics", D_SAMI, {
    drivers: [
      withDates(SAMI, {
        licence_until: "2026-12-01",
        insurance_until: "2026-12-15",
        inspection_until: "2027-08-01",
      }),
    ],
  });
  await expect(paperRow(page, "licence")).toContainText("Expiré");
  await expect(paperRow(page, "insurance")).toContainText("Expire aujourd'hui");
  await expect(page.locator("main h1")).toBeVisible();
  await expect(page.locator("main")).not.toContainText("ne peut pas être assigné");
});

test("BO-11 DR19 A13 a paper with no date is not set", async ({ page }) => {
  await open(page, "logistics", D_NEW);
  for (const paper of ["licence", "insurance", "inspection"])
    await expect(paperRow(page, paper)).toContainText("Non renseigné");
});

for (const role of ["management", "operations", "logistics"]) {
  test(`BO-11 DR27 the ${role} sees the cash card`, async ({ page }) => {
    const { api } = await open(page, role, D_SAMI);
    await expect(cashCard(page).getByRole("meter")).toHaveCount(2);
    await expect(cashCard(page).getByRole("link", { name: "Voir les caisses" })).toHaveAttribute(
      "href",
      /\/fr\/caisses$/,
    );
    expect(calls(api, "/cash")).toHaveLength(1);
    expect(api.unexpected).toEqual([]);
  });
}

test("BO-11 DR27 the admin has no cash card, and no cash is requested", async ({ page }) => {
  const { api } = await open(page, "admin", D_SAMI);
  await expect(documents(page)).toBeVisible();
  await expect(activity(page)).toContainText("214");
  await expect(page.locator("main form")).toBeVisible();
  await expect(cashCard(page)).toHaveCount(0);
  await expect(page.locator("main")).not.toContainText("Voir les caisses");
  expect(calls(api, "/cash")).toEqual([]);
});

test("BO-11 DR27 A13 cash: each segment against its ceiling, ok and near the limit, the handover time, no gap", async ({
  page,
}) => {
  await open(page, "logistics", D_SAMI);
  const b2b = cashCard(page).locator('li[data-segment="b2b"]');
  const b2c = cashCard(page).locator('li[data-segment="b2c"]');
  await expect(b2b).toContainText("B2B");
  await expect(b2b).toContainText("180,000");
  await expect(b2b).toContainText("500,000");
  await expect(b2b).toContainText("Sous le plafond");
  await expect(b2b.getByRole("meter")).toHaveAttribute("aria-valuenow", "36");
  await expect(b2c).toContainText("420,000");
  await expect(b2c).toContainText("Proche du plafond");
  await expect(b2c).toHaveAttribute("data-state", "warn");
  await expect(cashCard(page)).toContainText("À remettre avant le");
  await expect(cashCard(page)).toContainText("18 h 00");
  await expect(b2b).toContainText(/Missions déjà confiées : 60,000/);
  await expect(b2c).not.toContainText("Missions déjà confiées");
  await expect(cashCard(page)).toContainText("Écarts sur 30 j");
  await expect(cashCard(page)).toContainText("Aucun écart");
  await expect(cashCard(page)).toContainText("0,000");
});

test("BO-11 DR27 A13 cash: ceiling reached, late handover and the gaps, never netted", async ({
  page,
}) => {
  await open(page, "operations", D_SAMI, {
    cash: [
      {
        status: 200,
        body: {
          ...CASH,
          ceilings: {
            ...CASH.ceilings,
            b2c: { held_millimes: 510_000, ceiling_millimes: 500_000, state: "reached" },
          },
          late: true,
          gaps: { sessions: 2, missing_millimes: 12_500, extra_millimes: 3_000 },
        },
      },
    ],
  });
  const b2c = cashCard(page).locator('li[data-segment="b2c"]');
  await expect(b2c).toContainText("Plafond atteint");
  await expect(b2c.getByRole("meter")).toHaveAttribute("aria-valuenow", "100");
  await expect(cashCard(page)).toContainText("Remise en retard, COD bloqué");
  await expect(cashCard(page)).not.toContainText("À remettre avant le");
  await expect(cashCard(page)).toContainText("Manquant");
  await expect(cashCard(page)).toContainText("12,500");
  await expect(cashCard(page)).toContainText("En trop");
  await expect(cashCard(page)).toContainText("3,000");
  await expect(cashCard(page)).not.toContainText("Aucun écart");
});

test("BO-11 DR27 A13 nothing held: nothing to hand over", async ({ page }) => {
  const zero = { held_millimes: 0, ceiling_millimes: 500_000, state: "ok" };
  await open(page, "logistics", D_SAMI, {
    cash: [
      {
        status: 200,
        body: { ...CASH, ceilings: { b2b: zero, b2c: zero }, handover_due_at: null },
      },
    ],
  });
  await expect(cashCard(page)).toContainText("Rien à remettre");
});

test("BO-11 DR27 A13 a 503 on the cash says so and retries while the page stays", async ({
  page,
}) => {
  await open(page, "logistics", D_SAMI, {
    cash: [errorReply(503, "INTERNAL_ERROR"), { status: 200, body: CASH }],
  });
  await expect(cashCard(page)).toContainText("Impossible de charger la caisse");
  await expect(documents(page)).toBeVisible();
  await expect(activity(page)).toContainText("214");
  await cashCard(page).getByRole("button", { name: "Réessayer" }).click();
  await expect(cashCard(page).getByRole("meter")).toHaveCount(2);
});

test("BO-11 DR19 the licence date is saved, emptied to null, and a 400 is shown on its field", async ({
  page,
}) => {
  const { api } = await open(page, "logistics", D_SAMI, {
    patch: [
      { status: 200 },
      { status: 200 },
      errorReply(400, "VALIDATION_FAILED", [{ name: "licence_until", reason: "invalid" }]),
    ],
  });
  const licence = page.getByLabel("Permis valable jusqu'au");
  await expect(licence).toHaveValue("2029-03-20");
  const save = page.getByRole("button", { name: "Enregistrer", exact: true });
  await licence.fill("2030-01-31");
  await save.click();
  await expect(paperRow(page, "licence")).toContainText("31 janvier 2030");
  await licence.fill("");
  await save.click();
  await expect(paperRow(page, "licence")).toContainText("Non renseigné");
  await licence.fill("2031-05-05");
  await save.click();
  await expect(page.getByText("Date de permis invalide.")).toBeVisible();
  await expect(licence).toHaveAttribute("aria-invalid", "true");
  expect(patches(api).map((c) => c.body)).toEqual([
    { licence_until: "2030-01-31" },
    { licence_until: null },
    { licence_until: "2031-05-05" },
  ]);
});

test("BO-11 DR19 A12 the papers to renew: the tile and the badges", async ({ page }) => {
  await open(page, "logistics", null, {
    drivers: [SAMI, withDates(READY, { inspection_until: "2027-01-12" })],
  });
  const tile = page.getByTestId("renewals-tile");
  await expect(tile).toContainText("Documents à renouveler");
  await expect(tile).toContainText("3");
  await expect(tile).toContainText("Expirés ou sous 30 jours");
  await expect(tile.locator("> div")).toHaveClass(/bg-danger-tint/);
  const row = page.getByRole("row", { name: /Youssef K\./ });
  await expect(row).toContainText("Expire dans 28 j");
  await expect(row).toContainText("Expire dans 26 j");
  for (const header of ["Permis", "Assurance", "Visite"])
    await expect(page.getByRole("columnheader", { name: header, exact: true })).toBeVisible();
});

test("BO-11 DR19 A12 nothing to renew: the tile says 0 without the alert tone", async ({
  page,
}) => {
  await open(page, "management", null, { drivers: [NEWBIE] });
  const tile = page.getByTestId("renewals-tile");
  await expect(tile).toContainText("0");
  await expect(tile.locator("> div")).not.toHaveClass(/bg-danger-tint/);
});

// ESP-07: the note tile and the latest ratings of A13.

const ratingsCard = (page: Page) => cardOf(page, "ratings-title");

test("ESP-07 A13 the note tile is the average rounded down, with the count", async ({ page }) => {
  await open(page, "logistics", D_SAMI);
  await expect(activity(page)).toContainText("Note");
  await expect(activity(page)).toContainText("4,8 / 5");
  await expect(activity(page)).toContainText("sur 12 notes");
});

test("ESP-07 A13 with no rating: a dash, a sentence and one line in the card", async ({ page }) => {
  await open(page, "logistics", D_SAMI, {
    performance: [{ status: 200, body: { ...PERFORMANCE, ratings: 0, stars_total: 0 } }],
    ratings: [{ status: 200, body: { items: [] } }],
  });
  await expect(activity(page)).toContainText("Aucune note");
  await expect(activity(page)).not.toContainText("/ 5");
  await expect(activity(page)).not.toContainText("NaN");
  await expect(ratingsCard(page)).toContainText("Aucune note sur les 30 derniers jours.");
});

test("ESP-07 A13 the latest ratings: stars, date, author, words, comment as text, tracking number", async ({
  page,
}) => {
  const { api } = await open(page, "logistics", D_SAMI);
  const card = ratingsCard(page);
  const items = card.locator("li[data-rating]");
  await expect(items).toHaveCount(2);
  const first = items.first();
  await expect(first).toContainText("4 / 5");
  await expect(first).toContainText("4 étoiles sur 5");
  await expect(first).toContainText("14 décembre 2026");
  await expect(first).toContainText("Client");
  for (const word of ["Rapide", "Courtois", "Soigneux", "Retard"])
    await expect(first).toContainText(word);
  // Plain text: the markup is shown, not run, and the line break is kept.
  await expect(first).toContainText("<b>Sonné deux fois</b>");
  await expect(first.locator("b")).toHaveCount(0);
  await expect(first.locator("[dir=auto]")).toHaveCSS("white-space", "pre-wrap");
  await expect(first.getByRole("link", { name: "FG-7K4M-2QXP" })).toHaveAttribute(
    "href",
    `/fr/commandes/${RATINGS[0]!.order_id}`,
  );
  await expect(items.nth(1)).toContainText("Destinataire");
  await expect(items.nth(1)).toContainText("1 étoile sur 5");
  await expect(card).toContainText("Le livreur ne voit pas qui a noté.");
  expect(calls(api, "/ratings")).toHaveLength(1);
});

test("ESP-07 A13 a role with no order page reads the tracking number as text", async ({ page }) => {
  await open(page, "management", D_SAMI);
  await expect(ratingsCard(page)).toContainText("FG-7K4M-2QXP");
  await expect(ratingsCard(page).getByRole("link")).toHaveCount(0);
});

test("ESP-07 A13 a 403 on the ratings hides the card only", async ({ page }) => {
  await open(page, "logistics", D_SAMI, { ratings: [errorReply(403, "ACCESS_DENIED")] });
  await expect(activity(page)).toContainText("4,8 / 5");
  await expect(page.locator("main form")).toBeVisible();
  await expect(ratingsCard(page)).toHaveCount(0);
});

test("ESP-07 A13 a 503 on the ratings says so and retries while the page stays", async ({
  page,
}) => {
  await open(page, "logistics", D_SAMI, {
    ratings: [errorReply(503, "INTERNAL_ERROR"), { status: 200, body: { items: RATINGS } }],
  });
  await expect(ratingsCard(page)).toContainText("Impossible de charger les notes");
  await expect(page.locator("main form")).toBeVisible();
  await ratingsCard(page).getByRole("button", { name: "Réessayer" }).click();
  await expect(ratingsCard(page).locator("li[data-rating]")).toHaveCount(2);
});

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`ESP-07 A13 ratings with a very long word in ${locale.code} at ${viewport.width}px: no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const fake = driversFake();
      const api = await fakeApi(page, { me: me("logistics"), handlers: [fake.handler] });
      await page.goto(`/${locale.code}/livreurs/${D_SAMI}`);
      await expect(ratingsCard(page)).toContainText(LONG_WORD);
      await expect(activity(page)).toContainText(/[.,]8 \/ 5/);
      await checkPage(page, locale);
      expect(api.unexpected).toEqual([]);
    });
  }
}

// LIV-11 (XC5): the planning card of A13 and the weekly hours.

const hours = messages.fr.backoffice.drivers.detail.planning.form;
const planningCard = (page: Page) => cardOf(page, "planning-title");
const weekday = (scope: Locator, n: number) => scope.locator(`[data-weekday="${n}"]`);
const editButton = (page: Page) => page.getByRole("button", { name: "Modifier les horaires" });
const saveButton = (page: Page) =>
  dialogOf(page).getByRole("button", { name: "Enregistrer", exact: true });
const puts = (api: Awaited<ReturnType<typeof fakeApi>>) =>
  api.calls.filter((c) => c.method === "PUT");

test("LIV-11 A13 the planning card: the week with hours and zones, then only the days that differ", async ({
  page,
}) => {
  const { api } = await open(page, "operations", D_SAMI);
  const card = planningCard(page);
  await expect(card.locator("[data-weekday]")).toHaveCount(7);
  await expect(weekday(card, 1)).toContainText("Lundi08 h 00 à 17 h 00");
  await expect(weekday(card, 1)).toContainText("Les Berges du Lac, Zone fermée");
  await expect(weekday(card, 5)).toContainText("Repos");
  await expect(weekday(card, 6)).toContainText("Aucune zone précisée");
  await expect(card.locator("[data-day]")).toHaveCount(2);
  await expect(card.locator('[data-day="2026-12-15"]')).toContainText(
    "Tournée Lac matin à 08 h 30, 6 arrêts",
  );
  await expect(card.locator('[data-day="2026-12-17"]')).toContainText("Jeudi 17 décembre 2026");
  await expect(card.locator('[data-day="2026-12-17"]')).toContainText("Indisponible");
  expect(api.unexpected).toEqual([]);
});

for (const role of ["management", "operations"] as const) {
  test(`LIV-11 DR19 the ${role} reads the planning and has no button to change the hours`, async ({
    page,
  }) => {
    await open(page, role, D_SAMI);
    await expect(planningCard(page).locator("[data-weekday]")).toHaveCount(7);
    await expect(editButton(page)).toHaveCount(0);
  });
}

test("LIV-11 A13 no hours written and nothing coming: one message each", async ({ page }) => {
  const body = planningOf(D_SAMI, []);
  body.days = body.days.map((d) => ({ ...d, unavailable: false, state: "unplanned", rounds: [] }));
  await open(page, "logistics", D_SAMI, { planning: [{ status: 200, body }] });
  const card = planningCard(page);
  await expect(card).toContainText("Aucun horaire renseigné.");
  await expect(card).toContainText("Aucune indisponibilité ni tournée sur les 14 prochains jours.");
  await expect(card.locator("[data-weekday], [data-day]")).toHaveCount(0);
});

test("LIV-11 A13 a 503 on the planning says so and retries while the page stays", async ({
  page,
}) => {
  await open(page, "logistics", D_SAMI, {
    planning: [errorReply(503, "SERVICE_UNAVAILABLE"), { status: 200, body: planningOf(D_SAMI) }],
  });
  const card = planningCard(page);
  await expect(card).toContainText("Impossible de charger le planning.");
  await expect(page.locator("main h1")).toHaveText("Sami T.");
  await expect(editButton(page)).toHaveCount(0);
  await card.getByRole("button", { name: "Réessayer" }).click();
  await expect(card.locator("[data-weekday]")).toHaveCount(7);
});

for (const role of WRITE_ROLES) {
  test(`LIV-11 DR19 the ${role} changes the hours: one PUT with the whole week, and the card shows the answer`, async ({
    page,
  }) => {
    const { api, fake } = await open(page, role, D_SAMI);
    await editButton(page).click();
    const dialog = dialogOf(page);
    await expect(dialog).toContainText("Ils n'empêchent pas de lui affecter une course.");
    await weekday(dialog, 5).getByLabel("Travaille").check();
    await weekday(dialog, 5).getByLabel("Début").fill("10:00");
    await weekday(dialog, 5).getByLabel("Fin").fill("14:00");
    await weekday(dialog, 5).getByLabel("Les Berges du Lac, Tunis").check();
    await weekday(dialog, 6).getByLabel("Travaille").uncheck();
    await saveButton(page).click();
    await expect(dialog).toBeHidden();
    await expect(weekday(planningCard(page), 5)).toContainText("10 h 00 à 14 h 00");
    await expect(weekday(planningCard(page), 6)).toContainText("Repos");
    expect(puts(api)).toHaveLength(1);
    const sent = (fake.state.hours[0] as { shifts: { weekday: number; zone_ids: string[] }[] })
      .shifts;
    expect(sent.map((s) => s.weekday)).toEqual([1, 2, 3, 4, 5]);
    expect(sent[4]).toEqual({
      weekday: 5,
      start_time: "10:00",
      end_time: "14:00",
      zone_ids: [Z_LAC],
    });
    expect(sent[0]!.zone_ids).toEqual([Z_LAC, Z_OLD].sort());
    expect(api.unexpected).toEqual([]);
  });
}

test("LIV-11 A13 an end that is not after the start, or a missing time, is said on the day and nothing is sent", async ({
  page,
}) => {
  const { api } = await open(page, "logistics", D_SAMI);
  await editButton(page).click();
  const dialog = dialogOf(page);
  await weekday(dialog, 1).getByLabel("Fin").fill("08:00");
  await weekday(dialog, 5).getByLabel("Travaille").check();
  await saveButton(page).click();
  await expect(weekday(dialog, 1)).toContainText("La fin doit suivre le début.");
  await expect(weekday(dialog, 5)).toContainText("Indiquez le début et la fin.");
  await expect(weekday(dialog, 1).getByLabel("Fin")).toBeFocused();
  expect(puts(api)).toEqual([]);
});

test("LIV-11 R302 notADriverZone is shown on its weekday and the form keeps what was typed", async ({
  page,
}) => {
  await open(page, "logistics", D_SAMI, {
    hours: [
      errorReply(422, "RULE_REFUSED", [{ name: "shifts.1.zone_ids", reason: "notADriverZone" }]),
    ],
  });
  await editButton(page).click();
  const dialog = dialogOf(page);
  await weekday(dialog, 2).getByLabel("Fin").fill("18:00");
  await saveButton(page).click();
  await expect(weekday(dialog, 2)).toContainText("ne fait plus partie de la fiche");
  await expect(weekday(dialog, 1)).not.toContainText("ne fait plus partie");
  await expect(weekday(dialog, 2).getByLabel("Fin")).toHaveValue("18:00");
  await expect(dialog).not.toContainText("SERVER TEXT");
});

test("LIV-11 A13 an unanswered save keeps the form and says so; saving again sends the same week", async ({
  page,
}) => {
  const { api, fake } = await open(page, "logistics", D_SAMI, {
    hours: ["abort", { status: 200, body: planningOf(D_SAMI) }],
  });
  await editButton(page).click();
  const dialog = dialogOf(page);
  await weekday(dialog, 2).getByLabel("Fin").fill("18:00");
  await saveButton(page).click();
  await expect(dialog).toContainText("les horaires ne sont peut-être pas enregistrés");
  await expect(weekday(dialog, 2).getByLabel("Fin")).toHaveValue("18:00");
  await saveButton(page).click();
  await expect(dialog).toBeHidden();
  expect(fake.state.hours).toHaveLength(2);
  expect(fake.state.hours[1]).toEqual(fake.state.hours[0]);
  expect(api.unexpected).toEqual([]);
});

test("LIV-11 A13 closing with changes asks first; without changes it closes", async ({ page }) => {
  const { api } = await open(page, "logistics", D_SAMI);
  await editButton(page).click();
  await page.keyboard.press("Escape");
  await expect(dialogOf(page)).toBeHidden();

  await editButton(page).click();
  await weekday(dialogOf(page), 2).getByLabel("Fin").fill("18:00");
  await page.keyboard.press("Escape");
  await expect(dialogOf(page)).toContainText("Quitter sans enregistrer ?");
  await dialogOf(page).getByRole("button", { name: "Continuer" }).click();
  await expect(weekday(dialogOf(page), 2).getByLabel("Fin")).toHaveValue("18:00");
  await dialogOf(page).getByRole("button", { name: "Annuler" }).click();
  await dialogOf(page).getByRole("button", { name: "Quitter" }).click();
  await expect(dialogOf(page)).toBeHidden();
  await expect(weekday(planningCard(page), 2)).toContainText("08 h 00 à 17 h 00");
  expect(puts(api)).toEqual([]);
});

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`LIV-11 A13 the planning card and the hours dialog in ${locale.code} at ${viewport.width}px: no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const fake = driversFake();
      const api = await fakeApi(page, { me: me("logistics"), handlers: [fake.handler] });
      await page.goto(`/${locale.code}/livreurs/${D_SAMI}`);
      const card = planningCard(page);
      await expect(card.locator("[data-weekday]")).toHaveCount(7);
      await checkPage(page, locale);
      await card.getByRole("button").click();
      const dialog = dialogOf(page);
      await expect(dialog.locator("[data-weekday]")).toHaveCount(7);
      await checkPage(page, locale);
      expect(await dialog.evaluate((d) => d.scrollWidth - d.clientWidth)).toBeLessThanOrEqual(0);
      expect(api.unexpected).toEqual([]);
    });
  }
}

test("LIV-11 A13 #537 Back on changed hours asks before closing", async ({ page }) => {
  await open(page, "logistics", null);
  await page.getByRole("link", { name: "Sami T." }).click();
  await editButton(page).click();
  const dialog = dialogOf(page);
  const start = weekday(dialog, 1).locator('input[type="time"]').first();
  await start.fill("09:00");
  await page.evaluate(() => history.back());
  await expect(dialog).toContainText(hours.leave.title);
  await dialog.getByRole("button", { name: hours.leave.keep }).click();
  await expect(start).toHaveValue("09:00");
  await expect(page).toHaveURL(new RegExp(`/fr/livreurs/${D_SAMI}$`));
  await page.evaluate(() => history.back());
  await dialog.getByRole("button", { name: hours.leave.confirm }).click();
  await expect(page).toHaveURL(/\/fr\/livreurs$/);
  await expect(dialog).toHaveCount(0);
});

test("LIV-11 A13 #668 the Back button pressed twice on changed hours keeps them and asks", async ({
  page,
}) => {
  await open(page, "logistics", null);
  await page.getByRole("link", { name: "Sami T." }).click();
  await editButton(page).click();
  const dialog = dialogOf(page);
  const start = weekday(dialog, 1).locator('input[type="time"]').first();
  await start.fill("09:00");
  // The hours are in a dialog already: the page is asked twice, and the question takes the place of the hours.
  await pressBack(page, 2);
  await expect(dialog).toContainText(hours.leave.title);
  await dialog.getByRole("button", { name: hours.leave.keep }).click();
  await expect(start).toHaveValue("09:00");
  await expect(page).toHaveURL(new RegExp(`/fr/livreurs/${D_SAMI}$`));
});

// ZB3: the end of a driver (BO-11, DR19).

const accessCard = (page: Page) => cardOf(page, "access-title");
const identityCard = (page: Page) => cardOf(page, "identity-title");
const closeButton = (page: Page) => page.getByRole("button", { name: "Fermer l'accès" });
const confirmClose = (page: Page) => page.getByRole("button", { name: "Oui, fermer l'accès" });
const notice = (page: Page, text: string) =>
  page.locator("main div[tabindex='-1']").filter({ hasText: text });
const driverRefusal = (...reasons: string[]) =>
  errorReply(
    409,
    "STATE_CONFLICT",
    reasons.map((reason) => ({ name: "driver", reason })),
  );
const ALL_REASONS = driverRefusal("openMission", "parcelsHeld", "openCashSession");

const expectNoticeLinks = (page: Page) =>
  expect(page.locator("main div[tabindex='-1'] a")).toHaveCount(2);

async function expectClosedPage(page: Page) {
  await expect(page.locator("main").getByText("Accès fermé", { exact: true })).toBeVisible();
  await expect(page.getByText(/Accès fermé depuis le/)).toBeVisible();
  await expect(cardOf(page, "devices-title")).toHaveCount(0);
  await expect(planningCard(page)).toHaveCount(0);
  await expect(page.locator("main form")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Corriger le nom" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Modifier les horaires" })).toHaveCount(0);
  await expect(page.getByText(/ne peut pas être assigné/)).toHaveCount(0);
  await expect(documents(page).getByRole("link", { name: "Ouvrir la flotte" })).toHaveCount(0);
  // The history stays: figures, papers and ratings.
  await expect(documents(page)).toBeVisible();
  await expect(activity(page)).toBeVisible();
  await expect(cardOf(page, "ratings-title")).toBeVisible();
}

test("ZB3 BO-11 DR19 Logistique closes an access: confirmation, notice focused, the closed page", async ({
  page,
}) => {
  const { fake, api } = await open(page, "logistics", D_SAMI);
  await closeButton(page).click();
  await expect(accessCard(page)).toContainText("Son téléphone est retiré");
  // Escape and Annuler send nothing and give the focus back.
  await page.keyboard.press("Escape");
  await expect(closeButton(page)).toBeFocused();
  await closeButton(page).click();
  await accessCard(page).getByRole("button", { name: "Annuler" }).click();
  await expect(closeButton(page)).toBeFocused();
  expect(fake.state.ends).toEqual([]);
  await closeButton(page).click();
  await confirmClose(page).click();
  await expect(notice(page, "Accès fermé.")).toBeFocused();
  await expectClosedPage(page);
  await expect(page.getByRole("button", { name: "Rouvrir l'accès" })).toBeVisible();
  expect(fake.state.ends).toEqual([{ call: `POST /v1/drivers/${D_SAMI}/close`, body: null }]);
  expect(api.unexpected).toEqual([]);
});

test("ZB3 BO-11 DR19 the three refusals are shown together, each with its page", async ({
  page,
}) => {
  await open(page, "logistics", D_SAMI, { close: [ALL_REASONS] });
  await closeButton(page).click();
  await confirmClose(page).click();
  const lines = alertOf(page).getByRole("listitem");
  await expect(lines).toHaveCount(3);
  await expect(lines.nth(0)).toContainText("Une mission ou une proposition est encore ouverte");
  await expect(lines.nth(1)).toContainText("Des colis sont encore chez le livreur");
  await expect(lines.nth(2)).toContainText("La caisse n'est pas soldée.");
  for (const [name, path] of [
    ["Ouvrir le dispatch", "/fr/dispatch"],
    ["Ouvrir les colis", "/fr/colis"],
    ["Voir les caisses", "/fr/caisses"],
  ])
    await expect(alertOf(page).getByRole("link", { name })).toHaveAttribute("href", path!);
  await expect(page.locator("main").getByText("En service", { exact: true })).toBeVisible();
});

test("ZB3 BO-11 DR19 Admin, with no cash page, gets the cash refusal without a link", async ({
  page,
}) => {
  await open(page, "admin", D_SAMI, { close: [driverRefusal("openCashSession")] });
  await closeButton(page).click();
  await confirmClose(page).click();
  await expect(alertOf(page)).toContainText("La caisse n'est pas soldée.");
  await expect(alertOf(page).getByRole("link")).toHaveCount(0);
});

test("ZB3 BO-11 DR19 a lost answer to a close says so, and try again sends the same call", async ({
  page,
}) => {
  const { fake } = await open(page, "logistics", D_SAMI, {
    close: [{ status: 504 }, { status: 200, body: SAMI }],
  });
  await closeButton(page).click();
  await confirmClose(page).click();
  await expect(alertOf(page)).toContainText("La connexion a été coupée");
  await alertOf(page).getByRole("button", { name: "Réessayer" }).click();
  await expect(notice(page, "Accès fermé.")).toBeFocused();
  expect(fake.state.ends.map((e) => e.call)).toEqual([
    `POST /v1/drivers/${D_SAMI}/close`,
    `POST /v1/drivers/${D_SAMI}/close`,
  ]);
});

test("ZB3 BO-11 DR19 a close that went through without its answer: no retry is left that would reopen the access", async ({
  page,
}) => {
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket("**/v1/live", (ws) => {
    sockets.push(ws);
  });
  const { fake } = await open(page, "logistics", D_SAMI, { close: [{ status: 504 }] });
  await closeButton(page).click();
  await confirmClose(page).click();
  await expect(alertOf(page)).toContainText("La connexion a été coupée");
  // The server did close it: the end of duty is a live event, and the page reads the driver again without being asked.
  fake.state.drivers.find((d) => d.driver_id === D_SAMI)!.access_closed_at = CLOSED_AT;
  await expect.poll(() => sockets.length).toBe(1);
  const at = "2026-12-18T10:00:10Z";
  sockets[0]!.send(JSON.stringify({ type: "ready", at, heartbeat_seconds: 25 }));
  sockets[0]!.send(
    JSON.stringify({
      type: "event",
      id: "00000000-0000-4000-8000-000000000001",
      name: "driver.position",
      at,
      data: { driver_id: D_SAMI, on_duty: false },
    }),
  );
  await expect(page.getByRole("button", { name: "Rouvrir l'accès" })).toBeVisible();
  await expect(accessCard(page).getByRole("button", { name: "Réessayer" })).toHaveCount(0);
  expect(fake.state.ends.map((e) => e.call)).toEqual([`POST /v1/drivers/${D_SAMI}/close`]);
});

test("ZB3 BO-11 DR19 reopening an access brings the page back", async ({ page }) => {
  const { fake, api } = await open(page, "admin", GONE.driver_id, {
    drivers: [GONE],
    devices: [],
  });
  await expectClosedPage(page);
  await expect(accessCard(page)).toContainText(
    "il faudra enregistrer le téléphone à nouveau et redonner un véhicule",
  );
  await page.getByRole("button", { name: "Rouvrir l'accès" }).click();
  await expect(notice(page, "Accès rouvert.")).toBeFocused();
  await expect(cardOf(page, "devices-title")).toBeVisible();
  await expect(closeButton(page)).toBeVisible();
  await expect(page.locator("main").getByText("Hors service", { exact: true })).toBeVisible();
  expect(fake.state.ends.map((e) => e.call)).toEqual([`POST /v1/drivers/${GONE.driver_id}/reopen`]);
  expect(api.unexpected).toEqual([]);
});

test("ZB3 BO-11 DR19 the name is corrected: prefilled, checked, Escape cancels", async ({
  page,
}) => {
  const { fake } = await open(page, "logistics", D_SAMI);
  const opener = identityCard(page).getByRole("button", { name: "Corriger le nom" });
  const field = page.getByRole("textbox", { name: "Nom du livreur" });
  await opener.click();
  await expect(field).toHaveValue("Sami T.");
  await expect(field).toBeFocused();
  await expect(field).toHaveAttribute("maxlength", "120");
  await page.keyboard.press("Escape");
  await expect(opener).toBeFocused();
  await opener.click();
  await field.fill("   ");
  await page.getByRole("button", { name: "Enregistrer le nom" }).click();
  await expect(identityCard(page)).toContainText("Indiquez un nom de 1 à 120 caractères.");
  expect(fake.state.ends).toEqual([]);
  await field.fill(" Sami Trabelsi ");
  await page.getByRole("button", { name: "Enregistrer le nom" }).click();
  await expect(notice(page, "Nom corrigé.")).toBeFocused();
  await expect(page.locator("main h1")).toHaveText("Sami Trabelsi");
  expect(fake.state.ends).toEqual([
    { call: `PATCH /v1/drivers/${D_SAMI}`, body: { name: "Sami Trabelsi" } },
  ]);
});

test("ZB3 BO-11 DR19 an access closed meanwhile: the write is refused and the page reads the driver again", async ({
  page,
}) => {
  const { fake } = await open(page, "logistics", D_SAMI, {
    rename: [driverRefusal("accessClosed")],
  });
  await identityCard(page).getByRole("button", { name: "Corriger le nom" }).click();
  fake.state.drivers.find((d) => d.driver_id === D_SAMI)!.access_closed_at = CLOSED_AT;
  await page.getByRole("button", { name: "Enregistrer le nom" }).click();
  await expect(notice(page, "a été fermé entre-temps")).toBeFocused();
  await expectClosedPage(page);
});

test("ZB3 BO-11 LIV-01 DR19 an open phone registration is cancelled without a confirmation", async ({
  page,
}) => {
  const { fake } = await open(page, "logistics", D_NEW, {
    drivers: [NEW_WAITING],
    ...NO_PHONE,
  });
  await expect(waiting(page)).toBeVisible();
  await page.getByRole("button", { name: "Annuler l'enregistrement" }).click();
  await expect(notice(page, "Enregistrement annulé.")).toBeFocused();
  await expect(waiting(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Annuler l'enregistrement" })).toHaveCount(0);
  await expect(registerButton(page)).toBeVisible();
  expect(fake.state.ends.map((e) => e.call)).toEqual([
    `DELETE /v1/drivers/${D_NEW}/phone-registration`,
  ]);
});

test("ZB3 BO-11 DR19 the closed list is in the address, from page one, without the renewals total", async ({
  page,
}) => {
  const { api } = await open(page, "logistics", null, { drivers: [...DRIVERS, GONE] });
  await expect(page.getByRole("link", { name: "Sami T." })).toBeVisible();
  await expect(page.getByRole("link", { name: "Karim R." })).toHaveCount(0);
  await page.getByRole("button", { name: "Accès fermés" }).click();
  await expect(page).toHaveURL(/\/fr\/livreurs\?acces=fermes$/);
  await expect(page.getByRole("link", { name: "Karim R." })).toBeVisible();
  await expect(page.getByRole("link", { name: "Sami T." })).toHaveCount(0);
  await expect(page.getByRole("table").getByText("Accès fermé")).toBeVisible();
  await expect(page.getByTestId("renewals-tile")).toHaveCount(0);
  const last = api.calls.filter((c) => c.path === "/v1/drivers").at(-1)!;
  expect(last.search).toBe("?limit=20&closed=true");
  await page.reload();
  await expect(page.getByRole("link", { name: "Karim R." })).toBeVisible();
  await page.getByRole("button", { name: "Actifs" }).click();
  await expect(page).toHaveURL(/\/fr\/livreurs$/);
  await expect(page.getByRole("link", { name: "Sami T." })).toBeVisible();
});

test("ZB3 BO-11 DR19 an empty closed list says so", async ({ page }) => {
  await open(page, "logistics", null);
  await page.getByRole("button", { name: "Accès fermés" }).click();
  await expect(page.getByText("Aucun accès fermé.")).toBeVisible();
});

for (const role of READ_ROLES) {
  test(`ZB3 BO-11 DR19 ${role} sees the closed state and no button`, async ({ page }) => {
    await open(page, role, GONE.driver_id, { drivers: [GONE] });
    await expectClosedPage(page);
    await expect(accessCard(page)).toHaveCount(0);
    await expect(page.getByRole("button", { name: /accès/ })).toHaveCount(0);
  });
}

for (const locale of LOCALES.filter((l) => l.code !== "en")) {
  for (const viewport of VIEWPORTS) {
    test(`ZB3 BO-11 DR19 confirmation, refusals, closed page and closed list in ${locale.code} at ${viewport.width}px: no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const fake = driversFake({ drivers: [...DRIVERS, GONE], close: [ALL_REASONS] });
      const api = await fakeApi(page, { me: me("logistics"), handlers: [fake.handler] });
      const card = page.locator("main section[aria-labelledby='access-title']");
      await page.goto(`/${locale.code}/livreurs/${D_SAMI}`);
      await card.getByRole("button").click();
      await expect(card.getByRole("group")).toBeVisible();
      await checkPage(page, locale);
      await card.getByRole("group").getByRole("button").last().click();
      await expect(card.getByRole("listitem")).toHaveCount(3);
      await checkPage(page, locale);
      await page.goto(`/${locale.code}/livreurs/${GONE.driver_id}`);
      await expect(card.getByRole("button")).toBeVisible();
      await checkPage(page, locale);
      await page.goto(`/${locale.code}/livreurs?acces=fermes`);
      await expect(page.getByRole("link", { name: "Karim R." })).toBeVisible();
      await checkPage(page, locale);
      expect(api.unexpected).toEqual([]);
    });
  }
}

const giveUpButton = (page: Page) => page.getByRole("button", { name: "Fermer sans nouvelles" });
const refuseThenGiveUp = async (page: Page) => {
  await closeButton(page).click();
  await confirmClose(page).click();
  await giveUpButton(page).click();
  return accessCard(page).getByRole("group");
};

test("WA5 DR19 the second way is offered only after a refusal; Escape and Annuler send nothing", async ({
  page,
}) => {
  const { fake } = await open(page, "logistics", D_SAMI, { close: [ALL_REASONS] });
  await closeButton(page).click();
  await expect(giveUpButton(page)).toHaveCount(0);
  await confirmClose(page).click();
  await expect(accessCard(page)).toContainText("Livreur injoignable ?");
  await giveUpButton(page).click();
  const confirm = accessCard(page).getByRole("group");
  await expect(confirm.getByRole("button", { name: "Annuler" })).toBeFocused();
  await expect(confirm.getByRole("listitem")).toHaveCount(4);
  await expect(confirm).toContainText("Ils ne sont pas déclarés perdus");
  await page.keyboard.press("Escape");
  await expect(giveUpButton(page)).toBeFocused();
  await giveUpButton(page).click();
  await expect(confirm.getByRole("button", { name: "Oui, fermer l'accès" })).toHaveClass(
    /border-danger/,
  );
  await confirm.getByRole("button", { name: "Oui, fermer l'accès" }).click();
  await expect(confirm).toContainText("Indiquez le motif.");
  await confirm.getByRole("button", { name: "Annuler" }).click();
  await expect(giveUpButton(page)).toBeFocused();
  expect(fake.state.ends.map((e) => e.call)).toEqual([`POST /v1/drivers/${D_SAMI}/close`]);
});

test("WA5 DR19 closing without the driver sends the reason; the closed page says what is next", async ({
  page,
}) => {
  const { fake, api } = await open(page, "logistics", D_SAMI, { close: [ALL_REASONS] });
  const confirm = await refuseThenGiveUp(page);
  await confirm.getByRole("textbox", { name: "Motif" }).fill("Aucune réponse depuis trois jours");
  await confirm.getByRole("button", { name: "Oui, fermer l'accès" }).click();
  const done = notice(page, "le caissier doit les compter");
  await expect(done).toBeFocused();
  await expect(done.getByRole("link", { name: "Colis à récupérer" })).toHaveAttribute(
    "href",
    "/fr/colis?file=to_recover",
  );
  await expect(done.getByRole("link", { name: "Voir les caisses" })).toHaveAttribute(
    "href",
    "/fr/caisses",
  );
  await expectClosedPage(page);
  expect(fake.state.ends.at(-1)).toEqual({
    call: `POST /v1/drivers/${D_SAMI}/close-unreachable`,
    body: { reason: "Aucune réponse depuis trois jours" },
  });
  expect(api.unexpected).toEqual([]);
});

test("WA5 DR27 Admin, with no cash page, gets no link to it after closing", async ({ page }) => {
  await open(page, "admin", D_SAMI, { close: [driverRefusal("openCashSession")] });
  const confirm = await refuseThenGiveUp(page);
  await confirm.getByRole("textbox", { name: "Motif" }).fill("Injoignable");
  await confirm.getByRole("button", { name: "Oui, fermer l'accès" }).click();
  const done = notice(page, "le caissier doit les compter");
  await expect(done.getByRole("link", { name: "Colis à récupérer" })).toBeVisible();
  await expect(done.getByRole("link", { name: "Voir les caisses" })).toHaveCount(0);
});

test("WA5 DR19 work given meanwhile or a lost answer keeps the reason; the same call goes again", async ({
  page,
}) => {
  const { fake } = await open(page, "logistics", D_SAMI, {
    close: [ALL_REASONS],
    closeUnreachable: [driverRefusal("workChanged"), { status: 504 }, { status: 200, body: SAMI }],
  });
  const confirm = await refuseThenGiveUp(page);
  const reason = confirm.getByRole("textbox", { name: "Motif" });
  const yes = confirm.getByRole("button", { name: "Oui, fermer l'accès" });
  await reason.fill("Injoignable");
  await yes.click();
  await expect(confirm).toContainText("Du travail a été donné à cette personne entre-temps");
  await yes.click();
  await expect(confirm).toContainText("La connexion a été coupée");
  await expect(reason).toHaveValue("Injoignable");
  await yes.click();
  await expect(notice(page, "le caissier doit les compter")).toBeFocused();
  expect(fake.state.ends.slice(1).map((e) => e.call)).toEqual(
    Array(3).fill(`POST /v1/drivers/${D_SAMI}/close-unreachable`),
  );
});

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`WA5 DR19 A13 the confirmation without the driver in ${locale.code} at ${viewport.width}px: no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const fake = driversFake({ close: [ALL_REASONS] });
      const api = await fakeApi(page, { me: me("logistics"), handlers: [fake.handler] });
      const card = page.locator("main section[aria-labelledby='access-title']");
      await page.goto(`/${locale.code}/livreurs/${D_SAMI}`);
      await card.getByRole("button").click();
      await card.getByRole("group").getByRole("button").last().click();
      await expect(card.getByRole("listitem")).toHaveCount(3);
      await card.getByRole("button").last().click();
      await expect(card.getByRole("group")).toBeVisible();
      await card.getByRole("group").getByRole("button").last().click();
      await checkPage(page, locale);
      await card.getByRole("group").locator("textarea").fill("Injoignable");
      await card.getByRole("group").getByRole("button").last().click();
      await expectNoticeLinks(page);
      await checkPage(page, locale);
      expect(api.unexpected).toEqual([]);
    });
  }
}

test("BO-11 DR19 nothing is edited while a save is going; a value put back after a lost answer survives a live re-read and is sent", async ({
  page,
}) => {
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket("**/v1/live", (ws) => {
    sockets.push(ws);
  });
  const { api, fake } = await open(page, "logistics", D_SAMI);
  // The first save is held, then cut: its answer never comes.
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const lost: unknown[] = [];
  await page.route("**/v1/drivers/*/profile", async (route) => {
    if (route.request().method() !== "PATCH" || lost.length > 0) return route.fallback();
    lost.push(route.request().postDataJSON());
    await held;
    await route.abort();
  });
  const licence = page.getByLabel("Permis valable jusqu'au");
  const bardo = page.getByLabel("Le Bardo, Tunis");
  const lac = page.getByLabel("Les Berges du Lac, Tunis");
  const save = page.getByRole("button", { name: "Enregistrer", exact: true });
  await expect(licence).toBeVisible();
  const before = await licence.inputValue();
  await licence.fill("2028-02-03");
  await bardo.check();
  await save.click();
  await expect.poll(() => lost.length).toBe(1);
  await expect(licence).toBeDisabled();
  await expect(bardo).toBeDisabled();
  await expect(lac).toBeDisabled();

  release();
  await expect(alertOf(page)).toBeVisible();
  await expect(licence).toBeEnabled();
  await expect(bardo).toBeEnabled();
  await expect(licence).toHaveValue("2028-02-03");
  await expect(bardo).toBeChecked();

  await licence.fill(before);
  // The server did apply the save: a live position reads the driver again, and the profile now says so.
  fake.state.drivers.find((d) => d.driver_id === D_SAMI)!.licence_until = "2028-02-03";
  const reads = () =>
    api.calls.filter((c) => c.method === "GET" && c.path === `/v1/drivers/${D_SAMI}`).length;
  const known = reads();
  await expect.poll(() => sockets.length).toBe(1);
  const at = "2026-12-18T10:00:10Z";
  sockets[0]!.send(JSON.stringify({ type: "ready", at, heartbeat_seconds: 25 }));
  sockets[0]!.send(
    JSON.stringify({
      type: "event",
      id: "00000000-0000-4000-8000-000000000002",
      name: "driver.position",
      at,
      data: { driver_id: D_SAMI, on_duty: true },
    }),
  );
  await expect.poll(reads).toBeGreaterThan(known);
  await expect(page.getByText("Valable jusqu'au 3 février 2028")).toBeVisible();
  await expect(licence).toHaveValue(before);

  await save.click();
  await expect(page.getByText("Fiche enregistrée.")).toBeVisible();
  expect(patches(api).map((c) => (c.body as { licence_until: string }).licence_until)).toEqual([
    before,
  ]);
});

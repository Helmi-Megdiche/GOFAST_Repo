import { expect, test, type Page } from "@playwright/test";
import { NOW, alertStore, anAlert } from "./alerts-fixtures";
import { D_NEW, D_SAMI, SAMI, driversFake, errorReply, withDates } from "./drivers-fixtures";
import {
  D_MEHDI,
  V_BARE,
  V_MEHDI,
  V_NEW,
  V_RETIRED,
  V_SAMI,
  VEHICLES,
  fleetFake,
} from "./fleet-fixtures";
import { LOCALES, VIEWPORTS, alertOf, checkPage, fakeApi, me } from "./helpers";

// GES-03 R302 DR19, screen A27: the vehicles, their papers and their drivers, against a faked /v1 (fleet-fixtures.ts).

const READ_ONLY = ["management", "operations"] as const;
const WRITE = ["logistics", "admin"] as const;
// GES-07: the accountant opens /flotte for the expenses only (fleet-costs.spec.ts); a vehicle's page stays closed to them.
const NO_ACCESS = ["agent", "customer_service", "cashier"] as const;

type Options = Parameters<typeof fleetFake>[0];
async function open(page: Page, role: string, path = "/fr/flotte", options: Options = {}) {
  const fake = fleetFake(options);
  const api = await fakeApi(page, { me: me(role), handlers: [fake.handler] });
  await page.goto(path);
  return { api, fake };
}
const rows = (page: Page) => page.locator("main tbody tr");
const row = (page: Page, text: string) => rows(page).filter({ hasText: text });
const dialog = (page: Page) => page.getByRole("dialog");
const addButton = (page: Page) => page.getByRole("button", { name: "Ajouter un véhicule" });
const field = (page: Page, label: string | RegExp) =>
  dialog(page).getByLabel(label, { exact: typeof label === "string" });
const save = (page: Page) => page.getByRole("button", { name: "Enregistrer", exact: true });
/** On the edit form of a vehicle's page. */
const edit = (page: Page, label: string) =>
  page.locator("main form[novalidate]").getByRole("combobox", { name: label, exact: true });
const editText = (page: Page, label: RegExp) =>
  page.locator("main form[novalidate]").getByLabel(label);

/** XB1_SHOTS=<folder> writes the screens at twice the size, for the review. */
async function shot(page: Page, name: string, fullPage = true) {
  const folder = process.env.XB1_SHOTS;
  if (folder && !name.includes("-en-"))
    await page.screenshot({ path: `${folder}/${name}.png`, fullPage });
}

test.describe("screens", () => {
  test.use({ deviceScaleFactor: 2 });
  for (const locale of LOCALES) {
    for (const viewport of VIEWPORTS) {
      const size = `${locale.code}-${viewport.width}`;
      test(`GES-03 DR19 A27 list, create dialog, a vehicle and A13 in ${size}: lang, dir, no horizontal scroll, axe`, async ({
        page,
      }) => {
        await page.setViewportSize(viewport);
        const fleet = fleetFake();
        // The same papers for Sami as on his vehicle in the fleet.
        const drivers = driversFake({
          drivers: [withDates(SAMI, { inspection_until: "2027-01-12" })],
        });
        const api = await fakeApi(page, {
          me: me("logistics"),
          // The fleet first: it answers GET /v1/drivers with the four drivers of its choice.
          handlers: [fleet.handler, drivers.handler],
        });
        await page.goto(`/${locale.code}/flotte`);
        await expect(rows(page)).toHaveCount(4);
        await checkPage(page, locale);
        await shot(page, `A27-list-${size}`);

        await page.locator("main button").first().click();
        await expect(dialog(page).locator("select").last().locator("option")).toHaveCount(5);
        await checkPage(page, locale);
        await shot(page, `A27-create-${size}`, false);

        await page.goto(`/${locale.code}/flotte/${V_SAMI}`);
        await expect(page.locator("main form[novalidate]")).toBeVisible();
        await expect(page.locator("main form[novalidate] option")).not.toHaveCount(5);
        await checkPage(page, locale);
        await shot(page, `A27-detail-${size}`);

        await page.goto(`/${locale.code}/livreurs/${D_SAMI}`);
        await expect(page.getByRole("link", { name: "Moto Sym · 123 TU 4567" })).toBeVisible();
        await expect(page.locator("main form[novalidate]")).toBeVisible();
        await checkPage(page, locale);
        await shot(page, `A13-${size}`);
        expect(api.unexpected).toEqual([]);
      });
    }
  }

  test("GES-03 A13 without a vehicle at 360px: the message and the way to the fleet, axe", async ({
    page,
  }) => {
    await page.setViewportSize(VIEWPORTS[1]);
    const api = await fakeApi(page, { me: me("logistics"), handlers: [driversFake().handler] });
    await page.goto(`/fr/livreurs/${D_NEW}`);
    await expect(page.getByRole("link", { name: "Ouvrir la flotte" })).toBeVisible();
    await checkPage(page, LOCALES[0]);
    expect(api.unexpected).toEqual([]);
  });
});

test("GES-03 A27 the list: the columns, the state of each paper, the red rows and the banner", async ({
  page,
}) => {
  const { api, fake } = await open(page, "logistics");
  await expect(page.locator("main h1")).toHaveText("Flotte et matériel");
  await expect(rows(page)).toHaveCount(4);
  await expect(page.getByRole("columnheader")).toHaveText([
    "Véhicule",
    "Immatriculation",
    "Livreur",
    "Kilométrage",
    "Assurance",
    "Visite technique",
    "Prochain entretien",
  ]);
  // Ended or ending within 30 days: one on the bare vehicle, one for Mehdi, one for Sami.
  await expect(page.locator("main")).toContainText(
    "3 documents expirent bientôt ou sont expirés. Un véhicule expiré ne peut plus recevoir de mission.",
  );
  const sami = row(page, "123 TU 4567");
  await expect(sami).toContainText("mai 2027");
  await expect(sami).toContainText("Dans 28 j");
  await expect(sami).not.toHaveClass(/bg-danger/);
  await expect(sami.getByRole("link", { name: "Sami T." })).toHaveAttribute(
    "href",
    `/fr/livreurs/${D_SAMI}`,
  );
  await expect(sami.getByRole("link", { name: "Moto Sym" })).toHaveAttribute(
    "href",
    `/fr/flotte/${V_SAMI}`,
  );
  const mehdi = row(page, "118 TU 9921");
  await expect(mehdi).toContainText("Dans 7 j");
  await expect(mehdi).toHaveClass(/bg-danger/);
  // No name: the kind; no plate and no driver are said; a missing date and an ended one in words.
  const bare = row(page, "Utilitaire léger");
  await expect(bare).toContainText("À compléter");
  await expect(bare).toContainText("Sans livreur");
  await expect(bare).toContainText("Manquante");
  await expect(bare).toContainText("Expirée");
  await expect(bare).toHaveClass(/bg-danger/);
  expect(fake.state.lists[0]?.get("in_service")).toBe("true");
  expect(api.unexpected).toEqual([]);
});

test("GES-03 A27 the two views: out of service is asked apart, with no tint; no banner at zero, the singular at one", async ({
  page,
}) => {
  const { fake } = await open(page, "management", "/fr/flotte", {
    vehicles: VEHICLES.filter((v) => v.id === V_MEHDI || v.id === V_RETIRED),
  });
  await expect(page.locator("main")).toContainText(
    "1 document expire bientôt ou est expiré. Un véhicule expiré ne peut plus recevoir de mission.",
  );
  await page.getByRole("button", { name: "Retirés" }).click();
  await expect(row(page, "99 TU 100")).toContainText("Expirée");
  await expect(rows(page)).toHaveCount(1);
  await expect(row(page, "99 TU 100")).not.toHaveClass(/bg-danger/);
  expect(fake.state.lists.at(-1)?.get("in_service")).toBe("false");
  fake.state.vehicles = [];
  await page.getByRole("button", { name: "En service" }).click();
  await expect(page.getByText("Aucun véhicule en service.")).toBeVisible();
  await expect(page.locator("main")).not.toContainText("expire bientôt");
});

test("GES-03 A27 paging, a stale cursor, and a list that does not answer", async ({ page }) => {
  let fail: "stale" | "down" | null = null;
  const list = (q: URLSearchParams) => {
    if (fail === "down") return errorReply(503, "INTERNAL_ERROR");
    const cursor = q.get("cursor");
    if (cursor && fail === "stale")
      return errorReply(400, "VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]);
    return {
      status: 200,
      body: {
        items: [VEHICLES[cursor ? 2 : 1]],
        next_cursor: cursor ? null : "c2",
        renewals_total: 0,
      },
    };
  };
  await open(page, "operations", "/fr/flotte", { list });
  await expect(row(page, "118 TU 9921")).toBeVisible();
  await page.getByRole("button", { name: "Suivant" }).click();
  await expect(row(page, "215 TU 8730")).toBeVisible();
  await expect(page.getByText("Page 2")).toBeVisible();
  await page.getByRole("button", { name: "Précédent" }).click();
  await expect(row(page, "118 TU 9921")).toBeVisible();
  fail = "stale";
  await page.getByRole("button", { name: "Suivant" }).click();
  await expect(alertOf(page)).toContainText("Impossible de charger les véhicules.");
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(page.getByText("Page 1")).toBeVisible();
  fail = "down";
  await page.getByRole("button", { name: "Retirés" }).click();
  await expect(alertOf(page)).toContainText("Impossible de charger les véhicules.");
  fail = null;
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(row(page, "118 TU 9921")).toBeVisible();
});

for (const role of [...READ_ONLY, ...WRITE]) {
  const writes = (WRITE as readonly string[]).includes(role);
  test(`GES-03 DR19 the ${role} reads the fleet and ${writes ? "may change it" : "cannot change it"}`, async ({
    page,
  }) => {
    const { api } = await open(page, role);
    await expect(rows(page)).toHaveCount(4);
    await expect(
      page.getByRole("navigation", { name: "Back-office" }).getByRole("link", { name: "Flotte" }),
    ).toBeVisible();
    await expect(addButton(page)).toHaveCount(writes ? 1 : 0);
    await page.goto(`/fr/flotte/${V_SAMI}`);
    await expect(page.locator("main h1")).toHaveText("Moto Sym");
    await expect(
      page.getByRole("link", { name: "Voir les documents du véhicule" }),
    ).toHaveAttribute("href", `/fr/documents?vue=vehicules&vehicule=${V_SAMI}`);
    await expect(page.locator("main form[novalidate]")).toHaveCount(writes ? 1 : 0);
    await expect(page.getByRole("button", { name: "Retirer du service" })).toHaveCount(
      writes ? 1 : 0,
    );
    if (!writes) expect(api.calls.filter((c) => c.path === "/v1/drivers")).toEqual([]);
    expect(api.unexpected).toEqual([]);
  });
}

for (const role of NO_ACCESS) {
  test(`GES-03 DR19 the ${role} gets no access, and no vehicle is requested`, async ({ page }) => {
    const { api } = await open(page, role);
    await expect(page.locator("main h1")).toHaveText("Accès refusé");
    await page.goto(`/fr/flotte/${V_SAMI}`);
    await expect(page.locator("main h1")).toHaveText("Accès refusé");
    expect(api.calls.filter((c) => c.path.startsWith("/v1/vehicles"))).toEqual([]);
  });
}

test("GES-03 A27 an unknown vehicle, or an address that is not one, is not found", async ({
  page,
}) => {
  await open(page, "logistics", "/fr/flotte/8b1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0cff");
  await expect(page.locator("main h1")).toHaveText("Véhicule introuvable");
});

test("GES-03 A27 create: the required fields, the drivers who have a vehicle shown disabled with its plate, then the vehicle's page", async ({
  page,
}) => {
  const { api, fake } = await open(page, "logistics");
  await addButton(page).click();
  await dialog(page).getByRole("button", { name: "Ajouter", exact: true }).click();
  await expect(dialog(page)).toContainText("Choisissez un type.");
  await expect(dialog(page)).toContainText("Saisissez l'immatriculation.");
  expect(fake.state.creates).toEqual([]);

  const driver = field(page, "Livreur");
  await expect(driver.getByRole("option", { name: /Sami T\./ })).toHaveText(
    "Sami T. (a déjà le véhicule 123 TU 4567)",
  );
  await expect(driver.getByRole("option", { name: /Sami T\./ })).toBeDisabled();
  await expect(driver.getByRole("option", { name: "Hana M." })).toBeEnabled();

  await field(page, /^Type/).selectOption("moto");
  await field(page, /^Immatriculation/).fill(" 200 TU 1 ");
  await field(page, "Nom (marque et modèle)").fill("Moto Sym");
  await driver.selectOption(D_NEW);
  await field(page, "Assurance valable jusqu'au").fill("2027-12-31");
  await dialog(page).getByRole("button", { name: "Ajouter", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/fr/flotte/${V_NEW}$`));
  expect(fake.state.creates).toEqual([
    {
      kind: "moto",
      plate: "200 TU 1",
      name: "Moto Sym",
      driver_id: D_NEW,
      insurance_until: "2027-12-31",
      inspection_until: null,
    },
  ]);
  await expect(page.locator("main h1")).toHaveText("Moto Sym");
  expect(api.unexpected).toEqual([]);
});

const REFUSALS = [
  [
    422,
    "plate",
    "plateTaken",
    /^Immatriculation/,
    "Un autre véhicule a déjà cette immatriculation.",
  ],
  [400, "plate", "invalid", /^Immatriculation/, "Immatriculation invalide"],
  [422, "driver_id", "driverNotFound", /^Livreur/, "Ce livreur est introuvable ou inactif."],
  [409, "driver_id", "driverHasVehicle", /^Livreur/, "Ce livreur a déjà un autre véhicule."],
] as const;
for (const [status, name, reason, label, text] of REFUSALS) {
  test(`GES-03 A27 create: ${reason} is said under its field, in our words`, async ({ page }) => {
    await open(page, "admin", "/fr/flotte", {
      create: [errorReply(status, "RULE_REFUSED", [{ name, reason }])],
    });
    await addButton(page).click();
    await field(page, /^Type/).selectOption("moto");
    await field(page, /^Immatriculation/).fill("123 TU 4567");
    await field(page, "Livreur").selectOption(D_NEW);
    await dialog(page).getByRole("button", { name: "Ajouter", exact: true }).click();
    await expect(field(page, label)).toHaveAttribute("aria-invalid", "true");
    await expect(field(page, label)).toHaveAccessibleDescription(new RegExp(text));
    await expect(dialog(page)).not.toContainText("SERVER TEXT");
    // What was typed stays.
    await expect(field(page, /^Immatriculation/)).toHaveValue("123 TU 4567");
  });
}

test("GES-03 A27 a create cut at the gateway may have been done: it says so and the list is read again on close", async ({
  page,
}) => {
  const { fake } = await open(page, "logistics", "/fr/flotte", {
    create: [errorReply(502, "INTERNAL_ERROR")],
  });
  await addButton(page).click();
  await field(page, /^Type/).selectOption("moto");
  await field(page, /^Immatriculation/).fill("200 TU 1");
  await dialog(page).getByRole("button", { name: "Ajouter", exact: true }).click();
  await expect(dialog(page)).toContainText("le véhicule a peut-être été ajouté");
  const reads = fake.state.lists.length;
  await dialog(page).getByRole("button", { name: "Annuler" }).click();
  await expect.poll(() => fake.state.lists.length).toBe(reads + 1);
});

test("GES-03 A27 edit: only the changed fields are sent; nothing changed sends nothing", async ({
  page,
}) => {
  const { api, fake } = await open(page, "logistics", `/fr/flotte/${V_SAMI}`);
  await expect(edit(page, "Livreur")).toHaveValue(D_SAMI);
  // Mehdi has another vehicle.
  await expect(edit(page, "Livreur").getByRole("option", { name: /Mehdi/ })).toBeDisabled();
  await expect(edit(page, "Livreur").getByRole("option", { name: "Sami T." })).toBeEnabled();
  await save(page).click();
  await expect(page.getByText("Aucun changement à enregistrer.")).toBeVisible();
  expect(fake.state.patches).toEqual([]);

  await editText(page, /^Visite technique/).fill("2028-01-31");
  await edit(page, "Livreur").selectOption("");
  await save(page).click();
  await expect(page.getByText("Véhicule enregistré.")).toBeVisible();
  expect(fake.state.patches).toEqual([{ inspection_until: "2028-01-31", driver_id: null }]);
  await expect(page.locator('[data-paper="inspection"]')).toContainText("31 janvier 2028");
  expect(api.unexpected).toEqual([]);
});

test("GES-03 A27 edit: an emptied plate is refused here, a refusal of the server is said under its field, a date typed in part is not sent", async ({
  page,
}) => {
  const { fake } = await open(page, "admin", `/fr/flotte/${V_SAMI}`, {
    patch: [errorReply(422, "RULE_REFUSED", [{ name: "plate", reason: "plateTaken" }])],
  });
  const plate = editText(page, /^Immatriculation/);
  await plate.fill("");
  await save(page).click();
  await expect(plate).toHaveAccessibleDescription(/Saisissez l'immatriculation\./);
  await editText(page, /^Assurance/).focus();
  await page.keyboard.press("Backspace");
  await plate.fill("118 TU 9921");
  await save(page).click();
  await expect(page.getByText("Date incomplète")).toBeVisible();
  expect(fake.state.patches).toEqual([]);
  await editText(page, /^Assurance/).fill("2027-05-14");
  await save(page).click();
  await expect(plate).toHaveAccessibleDescription(/a déjà cette immatriculation/);
  expect(fake.state.patches).toEqual([{ plate: "118 TU 9921" }]);
});

test("GES-03 A27 edit: a save whose answer is lost was applied; the old name typed back is sent, not called unchanged", async ({
  page,
}) => {
  const { fake } = await open(page, "admin", `/fr/flotte/${V_SAMI}`, { patch: ["abort"] });
  const name = editText(page, /^Nom/);
  const before = await name.inputValue();
  await name.fill("Nom de trop");
  await save(page).click();
  await expect(page.locator("main form[novalidate]").getByRole("alert")).toBeVisible();
  await name.fill(before);
  await save(page).click();
  await expect.poll(() => fake.state.patches).toEqual([{ name: "Nom de trop" }, { name: before }]);
});

test("GES-03 R302 A27 take out of service after a confirmation, then put it back", async ({
  page,
}) => {
  const { api, fake } = await open(page, "logistics", `/fr/flotte/${V_SAMI}`);
  const retire = page.getByRole("button", { name: "Retirer du service" });
  await retire.click();
  await expect(dialog(page)).toContainText(
    "Sami T. n'aura plus de véhicule et ne recevra plus de mission",
  );
  await dialog(page).getByRole("button", { name: "Annuler" }).click();
  expect(fake.state.patches).toEqual([]);
  await retire.click();
  await expect(dialog(page).getByRole("button", { name: "Retirer", exact: true })).toHaveClass(
    /border-danger/,
  );
  await dialog(page).getByRole("button", { name: "Retirer", exact: true }).click();
  await expect(page.getByText("Véhicule retiré du service.")).toBeVisible();
  await expect(page.getByText("Retiré", { exact: true })).toBeVisible();
  // Out of service: no driver to choose.
  await expect(edit(page, "Livreur")).toHaveCount(0);
  await page.getByRole("button", { name: "Remettre en service" }).click();
  await expect(page.getByText("Véhicule remis en service.")).toBeVisible();
  await expect(edit(page, "Livreur")).toHaveValue("");
  expect(fake.state.patches).toEqual([{ in_service: false }, { in_service: true }]);
  expect(api.unexpected).toEqual([]);
});

test("GES-03 A27 a vehicle with no plate and no date: each is said, and the edit does not ask for the plate", async ({
  page,
}) => {
  const { fake } = await open(page, "logistics", `/fr/flotte/${V_BARE}`);
  await expect(page.locator("main h1")).toHaveText("Utilitaire léger");
  await expect(page.locator('[data-paper="insurance"]')).toContainText("Aucune date saisie");
  await expect(page.locator('[data-paper="insurance"]')).toContainText("Manquante");
  await editText(page, /^Assurance/).fill("2027-08-01");
  await save(page).click();
  // The empty plate is refused only when there was one.
  await expect(page.getByText("Véhicule enregistré.")).toBeVisible();
  expect(fake.state.patches).toEqual([{ insurance_until: "2027-08-01" }]);
});

test("GES-03 R302 the alert of an ending paper names it and opens the vehicle", async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date(NOW));
  const paper = { vehicle_id: V_MEHDI, paper: "insurance" as const, until: "2027-01-03" };
  const { handler } = alertStore([
    anAlert({
      kind: "vehiclePaperEnding",
      rule: "R302",
      recipient_role: "logistics",
      driver: { id: D_MEHDI, name: "Mehdi B." },
      order_id: null,
      tracking_number: null,
      vehicle_paper: { ...paper, plate: "118 TU 9921" },
      created_at: "2026-12-18T13:05:00Z",
    }),
    anAlert({
      kind: "vehiclePaperEnding",
      rule: "R302",
      recipient_role: "logistics",
      driver: { id: D_MEHDI, name: "Mehdi B." },
      order_id: null,
      tracking_number: null,
      vehicle_paper: { ...paper, plate: null, paper: "inspection" },
      created_at: "2026-12-18T12:05:00Z",
    }),
  ]);
  const fake = fleetFake();
  const api = await fakeApi(page, { me: me("logistics"), handlers: [handler, fake.handler] });
  await page.goto("/fr/alertes");
  // Two alerts of one kind and day are one group (BO8): its lines show once it is open.
  await page.locator("main [data-group] button[aria-expanded]").click();
  const lines = page.locator("main li[data-alert]");
  await expect(lines.first()).toContainText(
    "Assurance du véhicule 118 TU 9921 valable jusqu'au 3 janv. 2027",
  );
  await expect(lines.nth(1)).toContainText(
    "Visite technique du véhicule de Mehdi B. valable jusqu'au 3 janv. 2027",
  );
  await lines
    .first()
    .getByRole("link", { name: /^Voir le véhicule/ })
    .click();
  await expect(page).toHaveURL(new RegExp(`/fr/flotte/${V_MEHDI}$`));
  await expect(page.locator("main h1")).toHaveText("Moto Sym");
  expect(api.unexpected).toEqual([]);
});

test("GES-03 DR19 the edit form follows a vehicle read again, and sends the old name typed back over a colleague's rename", async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date("2026-12-15T09:00:00Z"));
  const { fake } = await open(page, "logistics", `/fr/flotte/${V_SAMI}`);
  const name = editText(page, /^Nom/);
  await expect(name).toBeVisible();
  const old = await name.inputValue();
  // A colleague renames the vehicle; a mileage reading then reads it again under the form.
  fake.state.vehicles.find((v) => v.id === V_SAMI)!.name = "Moto du dépôt";
  const mileage = page.getByRole("region", { name: "Kilométrage" });
  await mileage.getByRole("button", { name: "Ajouter un relevé" }).click();
  await field(page, /^Kilométrage/).fill("18 500");
  await dialog(page).getByRole("button", { name: "Ajouter", exact: true }).click();
  await expect(page.locator("main h1")).toHaveText("Moto du dépôt");
  await expect(name).toHaveValue("Moto du dépôt");

  await name.fill(old);
  await save(page).click();
  await expect(page.getByText("Véhicule enregistré.")).toBeVisible();
  expect(fake.state.patches).toEqual([{ name: old }]);
});

test("GES-03 DR19 nothing is edited on the vehicle's form while a save is going", async ({
  page,
}) => {
  const { fake } = await open(page, "logistics", `/fr/flotte/${V_SAMI}`);
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let sent = 0;
  await page.route("**/v1/vehicles/*", async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    sent++;
    await held;
    await route.abort();
  });
  const name = editText(page, /^Nom/);
  await name.fill("Moto du dépôt");
  await save(page).click();
  await expect.poll(() => sent).toBe(1);
  await expect(name).toBeDisabled();
  await expect(edit(page, "Type")).toBeDisabled();
  release();
  await expect(name).toBeEnabled();
  await expect(name).toHaveValue("Moto du dépôt");
  expect(fake.state.patches).toEqual([]);
});

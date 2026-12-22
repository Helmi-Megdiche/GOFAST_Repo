import { expect, test, type Page } from "@playwright/test";
import type { components } from "@fastgo/contract";
import { messages } from "@fastgo/i18n";
import { LOCALES, VIEWPORTS, apiError, checkPage, fakeApi, me, type Call } from "./helpers";

// BOR6 BO-08 BO-09 DR09 DR10 DR11 R208 T18 T44: A08, parcels and returns, and the parcel page, against a faked /v1 typed on the contract.
// Fake names only.

type Row = components["schemas"]["ParcelQueueItem"];
type Detail = components["schemas"]["ParcelDetail"];

const P1 = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b3001";
const P2 = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b3002";
const P3 = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b3003";
const ORDER = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b1001";
const DECL = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b4001";
const MISSION = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b5001";

const hours = (n: number) => new Date(Date.now() + n * 3_600_000).toISOString();
const failure = {
  reason_code: "recipientAbsent" as const,
  reason_note: "Voisin prévenu",
  at: "2026-12-21T09:00:00Z",
  photo_id: null,
};

const row = (id: string, barcode: string, over: Partial<Row> = {}): Row => ({
  parcel_id: id,
  barcode,
  order_id: ORDER,
  tracking_number: "FG-7K4M-2QXP",
  status: "delivery_failed",
  attempts: 1,
  last_failure: failure,
  sender_name: "Maison Rim",
  next_action: "awaitRecipient",
  deadline_at: hours(30),
  claim_ref: null,
  ...over,
});
const ROWS = [
  row(P1, "FG-7K4M-2QXP-1", { attempts: 2, next_action: "decideReturn", deadline_at: hours(-1) }),
  row(P2, "FG-A1VK-2RMJ-1", { sender_name: "Boutique Yasmine" }),
  row(P3, "FG-G3HY-7SQB-2", {
    sender_name: "Boutique Nour",
    attempts: 0,
    last_failure: null,
    next_action: null,
    deadline_at: null,
    claim_ref: "T-0001",
    status: "at_depot",
  }),
];
const counts = { undelivered: 18, returning: 7, at_depot: 11, lost_damaged: 2 };

const detail = (over: Partial<Detail> = {}): Detail => ({
  parcel_id: P1,
  barcode: "FG-7K4M-2QXP-1",
  order_id: ORDER,
  tracking_number: "FG-7K4M-2QXP",
  order_status: "in_transit",
  status: "delivery_failed",
  position: 1,
  parcel_count: 2,
  attempts: 1,
  last_failure: failure,
  recipient_slot: null,
  sender_name: "Maison Rim",
  recipient_name: "Sonia T.",
  next_action: "awaitRecipient",
  deadline_at: hours(30),
  claim_ref: null,
  weight_declared_g: 2000,
  weight_measured_g: null,
  weight_over_tolerance: false,
  return_fee_millimes: 5000,
  loss_declaration: null,
  delivery_mission: null,
  moves: [
    {
      from: null,
      to: "to_collect",
      at: "2026-12-20T08:00:00Z",
      actor_role: null,
      actor_name: null,
      reason_code: null,
      reason_note: null,
    },
    {
      from: "in_transit",
      to: "delivery_failed",
      at: "2026-12-21T09:00:00Z",
      actor_role: "driver",
      actor_name: "Sami T.",
      reason_code: "recipientAbsent",
      reason_note: null,
    },
  ],
  ...over,
});
const declaration = (declared_by: string) => ({
  id: DECL,
  parcel_id: P1,
  order_id: ORDER,
  declared_by,
  declared_at: "2026-12-21T10:00:00Z",
  reason: "Introuvable au dépôt",
  validated_by: null,
  validated_at: null,
});

type Reply = ReturnType<typeof apiError>;
const ok = (body: unknown = {}): Reply => ({ status: 200, body });
const refusal = (status: number, code: string, reason: string, name = "from"): Reply => ({
  status,
  body: {
    error: { code, message: "SERVER TEXT, never shown", fields: [{ name, reason }], trace_id: "t" },
  },
});

/** The list, the scan, one parcel and its actions. `act` answers every POST and DELETE; `state.parcel` is what the page reads. */
async function setup(
  page: Page,
  options: {
    role?: string;
    parcel?: Detail;
    rows?: Row[];
    search?: (q: string) => Reply;
    act?: (call: Call, n: number) => Reply | "abort";
  } = {},
) {
  const state = { parcel: options.parcel ?? detail() };
  let posts = 0;
  const api = await fakeApi(page, {
    me: me(options.role ?? "operations"),
    parcels: (query) => {
      const q = query.get("q");
      if (q !== null && options.search) return options.search(q);
      return ok({ items: options.rows ?? ROWS, next_cursor: null, counts });
    },
    handlers: [
      (call) => {
        if (call.method === "GET" && /^\/v1\/parcels\/[^/]+$/.test(call.path))
          return ok(state.parcel);
        if (call.method === "GET") return undefined;
        return (options.act ?? (() => ok()))(call, posts++);
      },
    ],
  });
  return Object.assign(api, { state });
}
type Api = Awaited<ReturnType<typeof setup>>;
const writes = (api: Api) => api.calls.filter((c) => c.method !== "GET");
const reads = (api: Api) => api.calls.filter((c) => c.path === `/v1/parcels/${P1}`).length;

const dialog = (page: Page) => page.getByRole("dialog");
const rowOf = (page: Page, code: string) => page.getByRole("row", { name: new RegExp(code) });
const notice = (page: Page, text: string) =>
  page.locator("main").getByRole("status").or(page.locator("main").getByRole("alert")).filter({
    hasText: text,
  });
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const openParcel = async (page: Page, options: Parameters<typeof setup>[1] = {}) => {
  const api = await setup(page, options);
  await page.goto(`/fr/colis/${P1}`);
  await expect(page.locator("main h1")).toHaveText("FG-7K4M-2QXP-1");
  return api;
};

const fr = messages.fr.backoffice.parcels;

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`BO-08 DR09 A08 in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const api = await setup(page);
      await page.goto(`/${locale.code}/colis`);
      await expect(page.getByText("FG-7K4M-2QXP-1")).toBeVisible();
      await checkPage(page, locale);
      // The scan dialog too.
      await button(page, messages[locale.code].backoffice.parcels.scan.open).click();
      await expect(dialog(page)).toBeVisible();
      await checkPage(page, locale);
      expect(api.unexpected).toEqual([]);
    });

    test(`BO-08 R208 the parcel page in ${locale.code} at ${viewport.width}px: axe, with the hand-back step`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const api = await setup(page, {
        parcel: detail({
          status: "returning",
          next_action: "handBack",
          weight_measured_g: 3000,
          weight_over_tolerance: true,
          loss_declaration: declaration("someone-else"),
          claim_ref: "T-0001",
          recipient_slot: {
            start_at: "2026-12-23T08:00:00Z",
            end_at: "2026-12-23T10:00:00Z",
            chosen_at: "2026-12-21T12:00:00Z",
          },
        }),
      });
      await page.goto(`/${locale.code}/colis/${P1}`);
      await expect(page.locator("main h1")).toHaveText("FG-7K4M-2QXP-1");
      await checkPage(page, locale);
      await button(page, messages[locale.code].backoffice.parcels.action.handBack).click();
      await expect(dialog(page)).toBeVisible();
      await checkPage(page, locale);
      expect(api.unexpected).toEqual([]);
    });
  }
}

test("BO-08 DR09 the four tabs with their counts, the tab in the address and in the query", async ({
  page,
}) => {
  const api = await setup(page);
  await page.goto("/fr/colis");
  const tab = (name: string) => page.getByRole("link", { name });
  await expect(tab("Non livrés (18)")).toHaveAttribute("aria-current", "page");
  await expect(tab("Au dépôt (11)")).toBeVisible();
  await expect(tab("Perdus ou endommagés (2)")).toBeVisible();
  await tab("Retours en cours (7)").click();
  await expect(page).toHaveURL(/\?file=returning$/);
  await expect(tab("Retours en cours (7)")).toHaveAttribute("aria-current", "page");
  await expect.poll(() => api.calls.at(-1)?.search).toBe("?queue=returning");
});

test("BO-08 T18 the table: attempts, next action, overdue deadline, claim link, link to the parcel", async ({
  page,
}) => {
  await setup(page);
  await page.goto("/fr/colis");
  const first = rowOf(page, "FG-7K4M-2QXP-1");
  await expect(first).toContainText("Maison Rim");
  await expect(first).toContainText("Destinataire absent");
  await expect(first).toContainText("2 sur 2");
  await expect(first).toContainText("Retour à décider");
  await expect(first).toContainText("Dépassée");
  const claim = rowOf(page, "FG-G3HY-7SQB-2");
  await expect(claim).toContainText("Réclamation ouverte");
  await expect(claim.getByRole("link", { name: /réclamation/ })).toHaveAttribute(
    "href",
    "/fr/reclamations/T-0001",
  );
  await expect(
    rowOf(page, "FG-A1VK-2RMJ-1").getByRole("link", { name: /Voir la page/ }),
  ).toHaveAttribute("href", `/fr/colis/${P2}`);
});

test("BO-09 T18 Décider opens the return step with the announced fee and sends the reason", async ({
  page,
}) => {
  const api = await setup(page);
  await page.goto("/fr/colis");
  await page.getByRole("button", { name: /Décider du retour/ }).click();
  await expect(dialog(page)).toContainText(/Frais de retour annoncés : 5,000\s?TND/);
  await dialog(page)
    .getByLabel(/Motif du retour/)
    .fill("Destinataire injoignable");
  await dialog(page).getByRole("button", { name: "Renvoyer à l'expéditeur" }).click();
  await expect(notice(page, "Retour enregistré")).toBeVisible();
  expect(writes(api).map((c) => [c.path, c.body])).toEqual([
    [`/v1/parcels/${P1}/return`, { from: "delivery_failed", reason: "Destinataire injoignable" }],
  ]);
});

for (const role of ["agent", "logistics", "admin"]) {
  test(`DR10 the ${role} may decide a return from the list`, async ({ page }) => {
    await setup(page, { role });
    await page.goto("/fr/colis");
    await expect(page.getByRole("button", { name: /Décider du retour/ })).toBeVisible();
  });
}
test("DR09 DR10 DR11 customer service sees the list and the page, with no action", async ({
  page,
}) => {
  const api = await setup(page, {
    role: "customer_service",
    parcel: detail({ status: "taken", next_action: null }),
  });
  await page.goto("/fr/colis");
  await expect(rowOf(page, "FG-7K4M-2QXP-1")).toBeVisible();
  await expect(page.getByRole("button", { name: /Décider/ })).toHaveCount(0);
  await page.goto(`/fr/colis/${P1}`);
  await expect(page.locator("main h1")).toHaveText("FG-7K4M-2QXP-1");
  await expect(page.locator("main form")).toHaveCount(0);
  await expect(page.locator("main button")).toHaveCount(0);
  expect(writes(api)).toEqual([]);
});
for (const role of ["management", "accountant", "cashier"]) {
  test(`DR09 the ${role} gets no access, and no parcel is requested`, async ({ page }) => {
    const api = await setup(page, { role });
    for (const path of ["/fr/colis", `/fr/colis/${P1}`]) {
      await page.goto(path);
      await expect(page.locator("main h1")).toHaveText("Accès refusé");
    }
    expect(api.calls.filter((c) => c.path.startsWith("/v1/parcels"))).toEqual([]);
  });
}

const scan = async (page: Page, text: string) => {
  await button(page, "Scanner un colis").click();
  const field = dialog(page).getByLabel("Scannez ou tapez le numéro du colis");
  await expect(field).toBeFocused();
  await field.fill(text);
  await field.press("Enter");
  return field;
};

test("BO-08 scan: one parcel opens its page", async ({ page }) => {
  const api = await setup(page, {
    search: () => ok({ items: [ROWS[0]], next_cursor: null }),
  });
  await page.goto("/fr/colis");
  await scan(page, "FG-7K4M-2QXP-1");
  await expect(page).toHaveURL(new RegExp(`/fr/colis/${P1}$`));
  expect(api.calls.some((c) => c.search === "?q=FG-7K4M-2QXP-1")).toBe(true);
});

test("BO-08 scan: a tracking number lists its parcels to pick", async ({ page }) => {
  await setup(page, { search: () => ok({ items: ROWS.slice(0, 2), next_cursor: null }) });
  await page.goto("/fr/colis");
  await scan(page, "FG-7K4M-2QXP");
  await expect(dialog(page)).toContainText("Plusieurs colis");
  await dialog(page)
    .getByRole("link", { name: /FG-A1VK-2RMJ-1/ })
    .click();
  await expect(page).toHaveURL(new RegExp(`/fr/colis/${P2}$`));
});

test("BO-08 scan: nothing found says so and keeps the field selected for the next scan", async ({
  page,
}) => {
  const api = await setup(page, { search: () => ok({ items: [], next_cursor: null }) });
  await page.goto("/fr/colis");
  const field = await scan(page, "FG-NOPE");
  await expect(dialog(page)).toContainText("Aucun colis trouvé pour FG-NOPE");
  await expect(field).toBeFocused();
  // The next scan types over the selection.
  await page.keyboard.type("FG-AUTRE");
  await expect(field).toHaveValue("FG-AUTRE");
  await page.keyboard.press("Enter");
  await expect(dialog(page)).toContainText("Aucun colis trouvé pour FG-AUTRE");
  expect(api.calls.filter((c) => c.search.startsWith("?q=")).map((c) => c.search)).toEqual([
    "?q=FG-NOPE",
    "?q=FG-AUTRE",
  ]);
});

test("BO-08 scan: a failure is said, and Enter tries again", async ({ page }) => {
  let n = 0;
  await setup(page, {
    search: () =>
      n++ === 0 ? apiError(500, "INTERNAL_ERROR") : ok({ items: [ROWS[0]], next_cursor: null }),
  });
  await page.goto("/fr/colis");
  const field = await scan(page, "FG-7K4M-2QXP-1");
  await expect(dialog(page)).toContainText("Le service ne répond pas");
  await field.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/fr/colis/${P1}$`));
});

test("BO-08 the parcel page: order, people, attempts, failure, moves newest first", async ({
  page,
}) => {
  await openParcel(page);
  const main = page.locator("main");
  await expect(main.getByRole("link", { name: "FG-7K4M-2QXP" })).toHaveAttribute(
    "href",
    `/fr/commandes/${ORDER}`,
  );
  for (const text of ["Remise ratée", "Sonia T.", "1 sur 2", "Voisin prévenu"])
    await expect(main).toContainText(text);
  const moves = page.getByRole("region", { name: "Mouvements" }).getByRole("listitem");
  await expect(moves.first()).toContainText("Sami T.");
  await expect(moves.first()).toContainText("Destinataire absent");
  await expect(moves.last()).toContainText("Système");
});

test("BO-08 an unknown parcel says so", async ({ page }) => {
  await fakeApi(page, { me: me("agent"), handlers: [() => apiError(404, "NOT_FOUND")] });
  await page.goto(`/fr/colis/${P1}`);
  await expect(page.locator("main")).toContainText("Ce colis n'existe pas.");
});

test("DR10 Reçu au dépôt: one POST with from=taken, the parcel read again, the notice focused", async ({
  page,
}) => {
  const api = await openParcel(page, { parcel: detail({ status: "taken", next_action: null }) });
  const before = reads(api);
  await button(page, "Reçu au dépôt").click();
  await expect(notice(page, "Colis reçu au dépôt.")).toBeVisible();
  await expect.poll(() => reads(api)).toBeGreaterThan(before);
  expect(writes(api).map((c) => [c.path, c.body])).toEqual([
    [`/v1/parcels/${P1}/depot`, { from: "taken" }],
  ]);
  await expect(page.locator("main [tabindex='-1']:focus")).toContainText("Colis reçu au dépôt.");
});

for (const [name, reply, text] of [
  ["409 pickupOpen", refusal(409, "STATE_CONFLICT", "pickupOpen"), fr.outcome.pickupOpen],
  ["409 staleFrom", refusal(409, "STATE_CONFLICT", "staleFrom"), fr.outcome.staleFrom],
  ["409 notReceivable", refusal(409, "STATE_CONFLICT", "notReceivable"), fr.outcome.notReceivable],
  ["403", apiError(403, "ACCESS_DENIED"), fr.outcome.forbidden],
  ["404", apiError(404, "NOT_FOUND"), fr.outcome.notFound],
  ["400", apiError(400, "VALIDATION_FAILED"), fr.outcome.rejected],
  ["422", apiError(422, "RULE_REFUSED"), fr.outcome.rejected],
  ["a 409 busy", refusal(409, "STATE_CONFLICT", "busy", "request"), fr.outcome.unavailable],
  ["a cut", "abort", fr.outcome.unavailable],
] as const) {
  test(`DR10 depot answer ${name} has its text and never the server's`, async ({ page }) => {
    await openParcel(page, {
      parcel: detail({ status: "taken", next_action: null }),
      act: () => reply,
    });
    await button(page, "Reçu au dépôt").click();
    await expect(notice(page, text)).toBeVisible();
    await expect(page.locator("main")).not.toContainText("SERVER TEXT");
  });
}

test("DR10 a 401 on an action reads the session again and goes to sign-in", async ({ page }) => {
  const api = await setup(page, {
    parcel: detail({ status: "taken", next_action: null }),
    act: () => {
      api.me = null;
      return apiError(401, "AUTH_REQUIRED");
    },
  });
  await page.goto(`/fr/colis/${P1}`);
  await button(page, "Reçu au dépôt").click();
  await expect(page).toHaveURL(/\/fr\/connexion/);
});

test("T18 DR10 a failed delivery offers a new try and a return; the return from the depot says from=at_depot", async ({
  page,
}) => {
  const api = await openParcel(page);
  await button(page, "Nouvel essai").click();
  await dialog(page).getByRole("button", { name: "Lancer un nouvel essai" }).click();
  await expect(notice(page, fr.outcome.retried)).toBeVisible();
  api.state.parcel = detail({ status: "at_depot", next_action: "newAttempt" });
  await page.reload();
  await button(page, "Retour à l'expéditeur").click();
  await dialog(page)
    .getByLabel(/Motif du retour/)
    .fill("Refus");
  await dialog(page).getByRole("button", { name: "Renvoyer à l'expéditeur" }).click();
  await expect(notice(page, "Retour enregistré")).toBeVisible();
  expect(writes(api).map((c) => [c.path, c.body])).toEqual([
    [`/v1/parcels/${P1}/retry`, { from: "delivery_failed" }],
    [`/v1/parcels/${P1}/return`, { from: "at_depot", reason: "Refus" }],
  ]);
});

test("T18 R501 decideReturn: Retour proposé, the fee, no new try", async ({ page }) => {
  await openParcel(page, { parcel: detail({ attempts: 2, next_action: "decideReturn" }) });
  await expect(page.locator("main")).toContainText("Retour proposé");
  await expect(page.locator("main")).toContainText(/Frais de retour annoncés : 5,000\s?TND/);
  await expect(button(page, "Nouvel essai")).toHaveCount(0);
  await expect(button(page, "Retour à l'expéditeur")).toBeVisible();
});

test("T44 DR10 hand back with no fault of GOFAST shows the fee and sends fault none", async ({
  page,
}) => {
  const api = await openParcel(page, {
    parcel: detail({ status: "returning", next_action: "handBack" }),
  });
  await button(page, "Rendu à l'expéditeur").click();
  await expect(dialog(page)).toContainText(/5,000\s?TND/);
  await dialog(page).getByRole("button", { name: "Confirmer la remise" }).click();
  await expect(notice(page, fr.outcome.handedBack)).toBeVisible();
  expect(writes(api).map((c) => [c.path, c.body])).toEqual([
    [`/v1/parcels/${P1}/hand-back`, { from: "returning", fault: "none" }],
  ]);
});

test("T44 DR10 hand back with GOFAST at fault is free and needs a reason; a cut sends the same body again", async ({
  page,
}) => {
  const api = await openParcel(page, {
    parcel: detail({ status: "returning", next_action: "handBack" }),
    act: (_, n) => (n === 0 ? "abort" : ok()),
  });
  await button(page, "Rendu à l'expéditeur").click();
  await dialog(page).getByText("Faute de GOFAST", { exact: true }).click();
  await expect(dialog(page)).toContainText("Retour gratuit : GOFAST est en tort.");
  const send = dialog(page).getByRole("button", { name: "Confirmer la remise" });
  await send.click();
  await expect(dialog(page)).toContainText("Indiquez ce qui s'est passé.");
  expect(writes(api)).toEqual([]);
  await dialog(page)
    .getByLabel(/Ce que GOFAST a mal fait/)
    .fill("Mauvaise adresse saisie");
  await send.click();
  await expect(dialog(page)).toContainText("ne répond pas");
  await send.click();
  await expect(notice(page, fr.outcome.handedBack)).toBeVisible();
  const body = { from: "returning", fault: "gofast", reason: "Mauvaise adresse saisie" };
  expect(writes(api).map((c) => c.body)).toEqual([body, body]);
});

test("DR10 a lost parcel found goes back to the depot", async ({ page }) => {
  const api = await openParcel(page, { parcel: detail({ status: "lost", next_action: null }) });
  await button(page, "Colis retrouvé").click();
  await expect(notice(page, fr.outcome.found)).toBeVisible();
  expect(writes(api).map((c) => [c.path, c.body])).toEqual([
    [`/v1/parcels/${P1}/found`, { from: "lost" }],
  ]);
});

test("R208 DR10 weighing: 2,5 kg goes as 2500 g; a bad text sends nothing", async ({ page }) => {
  const api = await openParcel(page);
  const field = page.getByLabel("Poids mesuré (kg)");
  await field.fill("2,55");
  await button(page, "Enregistrer le poids").click();
  await expect(page.locator("main")).toContainText(fr.weight.invalid);
  expect(writes(api)).toEqual([]);
  await field.fill("2,5");
  await button(page, "Enregistrer le poids").click();
  await expect(notice(page, fr.outcome.weighed)).toBeVisible();
  expect(writes(api).map((c) => [c.path, c.body])).toEqual([
    [`/v1/parcels/${P1}/weight`, { from: "delivery_failed", weight_g: 2500 }],
  ]);
});

test("R208 the gap above the tolerance warns that the client is told by SMS", async ({ page }) => {
  await openParcel(page, {
    parcel: detail({ weight_measured_g: 3000, weight_over_tolerance: true }),
  });
  await expect(page.locator("main")).toContainText(fr.weight.gap);
});

test("R208 DR10 409 notWeighable has its text", async ({ page }) => {
  await openParcel(page, { act: () => refusal(409, "STATE_CONFLICT", "notWeighable") });
  await page.getByLabel("Poids mesuré (kg)").fill("2");
  await button(page, "Enregistrer le poids").click();
  await expect(notice(page, fr.outcome.notWeighable)).toBeVisible();
});

for (const role of ["operations", "agent", "logistics"]) {
  test(`DR11 the ${role} declares a loss with a reason`, async ({ page }) => {
    const api = await openParcel(page, { role });
    await button(page, "Déclarer le colis perdu").click();
    const send = dialog(page).getByRole("button", { name: "Déclarer la perte" });
    await send.click();
    await expect(dialog(page)).toContainText(fr.loss.declareRequired);
    await dialog(page)
      .getByLabel(/Motif de la perte/)
      .fill("Introuvable");
    await send.click();
    await expect(notice(page, fr.outcome.lossDeclared)).toBeVisible();
    expect(writes(api).map((c) => [c.path, c.body])).toEqual([
      [`/v1/parcels/${P1}/loss-declarations`, { from: "delivery_failed", reason: "Introuvable" }],
    ]);
  });
}
test("DR11 the admin does not declare a loss", async ({ page }) => {
  await openParcel(page, { role: "admin" });
  await expect(button(page, "Déclarer le colis perdu")).toHaveCount(0);
});

test("DR11 Operations validates someone else's declaration, after a confirm", async ({ page }) => {
  const api = await openParcel(page, {
    parcel: detail({
      next_action: "validateLoss",
      loss_declaration: declaration("acc-someone"),
    }),
  });
  await expect(page.locator("main")).toContainText("Introuvable au dépôt");
  await button(page, "Valider la perte").click();
  await dialog(page).getByRole("button", { name: "Valider la perte" }).click();
  await expect(notice(page, fr.outcome.lossValidated)).toBeVisible();
  expect(writes(api).map((c) => [c.path, c.body])).toEqual([
    [`/v1/loss-declarations/${DECL}/validate`, { from: "delivery_failed" }],
  ]);
});

test("DR11 the person who declared cannot validate", async ({ page }) => {
  await openParcel(page, {
    parcel: detail({ loss_declaration: declaration("acc-operations") }),
  });
  await expect(page.locator("main")).toContainText(fr.loss.sameActor);
  await expect(button(page, "Valider la perte")).toHaveCount(0);
});

for (const [name, reply, text] of [
  ["403 SAME_ACTOR", apiError(403, "SAME_ACTOR"), fr.outcome.sameActor],
  [
    "409 alreadyValidated",
    refusal(409, "STATE_CONFLICT", "alreadyValidated"),
    fr.outcome.alreadyValidated,
  ],
  ["409 notLostable", refusal(409, "STATE_CONFLICT", "notLostable"), fr.outcome.notLostable],
] as const) {
  test(`DR11 validation answer ${name} has its text`, async ({ page }) => {
    await openParcel(page, {
      parcel: detail({ loss_declaration: declaration("acc-someone") }),
      act: () => reply,
    });
    await button(page, "Valider la perte").click();
    await dialog(page).getByRole("button", { name: "Valider la perte" }).click();
    await expect(notice(page, text)).toBeVisible();
  });
}

test("DR08 the unanswered delivery offer is taken back; after a cut the same key goes again", async ({
  page,
}) => {
  const api = await openParcel(page, {
    parcel: detail({
      status: "at_depot",
      next_action: "newAttempt",
      delivery_mission: { mission_id: MISSION, status: "proposed", driver_name: "Sami T." },
    }),
    act: (_, n) => (n === 0 ? "abort" : ok()),
  });
  await button(page, "Retirer l'offre").click();
  const send = dialog(page).getByRole("button", { name: "Retirer l'offre" });
  await send.click();
  await expect(dialog(page)).toContainText("ne répond pas");
  // Closed and opened again: still the same attempt.
  await dialog(page).getByRole("button", { name: "Fermer" }).click();
  await button(page, "Retirer l'offre").click();
  await send.click();
  await expect(notice(page, fr.outcome.offerRemoved)).toBeVisible();
  const sent = writes(api);
  expect(sent.map((c) => [c.method, c.path, c.search])).toEqual(
    Array(2).fill(["DELETE", "/v1/dispatch/assignments", `?mission_id=${MISSION}&from=proposed`]),
  );
  expect(sent[0]!.headers["idempotency-key"]).toBeTruthy();
  expect(sent[1]!.headers["idempotency-key"]).toBe(sent[0]!.headers["idempotency-key"]);
});

test("BO-08 a double click sends one request", async ({ page }) => {
  const api = await openParcel(page, { parcel: detail({ status: "taken", next_action: null }) });
  await button(page, "Reçu au dépôt").dblclick();
  await expect(notice(page, fr.outcome.received)).toBeVisible();
  expect(writes(api)).toHaveLength(1);
});

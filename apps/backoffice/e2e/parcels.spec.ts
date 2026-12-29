import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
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
  attempts_max: 2,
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
const counts = {
  undelivered: 18,
  returning: 7,
  at_depot: 11,
  lost_damaged: 2,
  agent_validation: 1,
  price_answer: 3,
  to_recover: 2,
};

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
  attempts_max: 2,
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
  agent_validation: null,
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

test("BO-08 DR09 the tabs with their counts, the tab in the address and in the query", async ({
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
  await expect(main.getByRole("link", { name: "FG-7K4M-2QXP", exact: true })).toHaveAttribute(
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

for (const locale of LOCALES) {
  test(`BO-08 DR10 ${locale.code}: the parcel page downloads this parcel's label`, async ({
    page,
  }) => {
    await setup(page);
    await page.goto(`/${locale.code}/colis/${P1}`);
    const name = messages[locale.code].backoffice.parcels.detail.printLabelOf.replace(
      "{code}",
      "FG-7K4M-2QXP-1",
    );
    const link = page.getByRole("link", { name });
    await expect(link).toHaveText(messages[locale.code].backoffice.parcels.detail.printLabel);
    await expect(link).toHaveAttribute(
      "href",
      `/v1/parcel-labels?order_id=${ORDER}&parcel_id=${P1}&lang=${locale.code}&format=a6`,
    );
    await expect(link).toHaveAttribute("download", "");
  });
}

const printLink = (page: Page) => page.locator('main a[href^="/v1/parcel-labels"]');

test("DR10 customer service gets no label to print", async ({ page }) => {
  await openParcel(page, { role: "customer_service" });
  await expect(page.locator("#parcel-info")).toBeVisible();
  await expect(printLink(page)).toHaveCount(0);
});

test("BO-08 a parcel already handed over has no label to print", async ({ page }) => {
  await openParcel(page, { parcel: detail({ status: "handed_over", next_action: null }) });
  await expect(page.locator("#parcel-info")).toBeVisible();
  await expect(printLink(page)).toHaveCount(0);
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
  await expect(notice(page, fr.outcome.received)).toBeVisible();
  await expect.poll(() => reads(api)).toBeGreaterThan(before);
  expect(writes(api).map((c) => [c.path, c.body])).toEqual([
    [`/v1/parcels/${P1}/depot`, { from: "taken" }],
  ]);
  await expect(page.locator("main [tabindex='-1']:focus")).toContainText(fr.outcome.received);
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

test("R501 ZA3 an order with three tries still offers one after the second", async ({ page }) => {
  await openParcel(page, { parcel: detail({ attempts: 2, attempts_max: 3 }) });
  await expect(page.locator("main")).toContainText("2 sur 3");
  await expect(button(page, "Nouvel essai")).toBeVisible();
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
  await dialog(page).getByText("Faute d'Apex Delivery", { exact: true }).click();
  await expect(dialog(page)).toContainText("Retour gratuit : Apex Delivery est en tort.");
  const send = dialog(page).getByRole("button", { name: "Confirmer la remise" });
  await send.click();
  await expect(dialog(page)).toContainText("Indiquez ce qui s'est passé.");
  expect(writes(api)).toEqual([]);
  await dialog(page)
    .getByLabel(/Ce qu'Apex Delivery a mal fait/)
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
  await expect(button(page, "Retirer l'offre")).toHaveClass(/border-danger/);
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

// LIV-07 R401 T15: a driver waits, an agent calls the recipient and validates.

const REQUEST = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b6001";
type Validation = NonNullable<Detail["agent_validation"]>;
const request = (over: Partial<Validation> = {}): Validation => ({
  request_id: REQUEST,
  requested_at: "2026-12-23T08:12:00Z",
  driver_name: "Sami T.",
  validated_at: null,
  validated_by_name: null,
  used_at: null,
  open: true,
  ...over,
});
const validated = {
  validated_at: "2026-12-23T08:16:00Z",
  validated_by_name: "Nadia B.",
  open: false,
};
const waiting = (over: Partial<Detail> = {}) =>
  detail({
    status: "in_transit",
    next_action: null,
    deadline_at: null,
    last_failure: null,
    attempts: 0,
    delivery_mission: { mission_id: MISSION, status: "arrived", driver_name: "Sami T." },
    agent_validation: request(),
    moves: [
      ...detail().moves.slice(0, 1),
      {
        from: "taken",
        to: "in_transit",
        at: "2026-12-23T07:30:00Z",
        actor_role: "driver",
        actor_name: "Sami T.",
        reason_code: null,
        reason_note: null,
      },
    ],
    ...over,
  });
const WAITING_ROW = row(P1, "FG-7K4M-2QXP-1", {
  status: "in_transit",
  attempts: 0,
  last_failure: null,
  next_action: null,
  deadline_at: null,
});
const card = (page: Page, locale: "fr" | "ar" | "en" = "fr") =>
  page.getByRole("region", { name: messages[locale].backoffice.parcels.agentValidation.title });
const av = fr.agentValidation;

/** The page and its API, where the POST validates the request the next read shows. */
async function openWaiting(page: Page, options: Parameters<typeof setup>[1] = {}) {
  const api: Api = await setup(page, {
    parcel: waiting(),
    act: () => {
      api.state.parcel = waiting({ agent_validation: request(validated) });
      return ok(request(validated));
    },
    ...options,
  });
  await page.goto(`/fr/colis/${P1}`);
  await expect(card(page)).toBeVisible();
  return api;
}
const confirm = async (page: Page) => {
  await button(page, av.validate).click();
  await dialog(page).getByLabel(av.called).check();
  await dialog(page).getByRole("button", { name: av.submit }).click();
};

test("T15 LIV-07 from the tab to the page to the confirm, the checkbox required", async ({
  page,
}) => {
  const api = await setup(page, {
    role: "agent",
    rows: [WAITING_ROW],
    parcel: waiting(),
    act: () => {
      api.state.parcel = waiting({ agent_validation: request(validated) });
      return ok(request(validated));
    },
  });
  await page.goto("/fr/colis");
  await expect(page.getByRole("link", { name: "Non livrés (18)" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await page.getByRole("link", { name: "À valider (1)" }).click();
  await expect(page).toHaveURL(/\?file=agent_validation$/);
  await expect.poll(() => api.calls.at(-1)?.search).toBe("?queue=agent_validation");
  const line = rowOf(page, "FG-7K4M-2QXP-1");
  await expect(line).toContainText(fr.next.validateByPhone);
  await line.getByRole("link", { name: /Voir la page/ }).click();

  // The card comes first in the left column; it shows no phone number, only the way to the order.
  await expect(page.locator("main section").first()).toHaveAccessibleName(av.title);
  await expect(card(page)).toContainText(/Sami T\. demande la validation depuis 09\sh\s12/);
  await expect(card(page)).toContainText(av.instruction);
  await expect(page.locator("main")).toContainText(fr.action.explain.awaitValidation);
  await expect(card(page)).not.toContainText("+216");
  await expect(card(page).getByRole("link", { name: av.orderLink })).toHaveAttribute(
    "href",
    `/fr/commandes/${ORDER}`,
  );

  await button(page, av.validate).click();
  await expect(dialog(page)).toContainText("FG-7K4M-2QXP-1");
  const send = dialog(page).getByRole("button", { name: av.submit });
  await send.click();
  await expect(dialog(page)).toContainText(av.calledRequired);
  expect(writes(api)).toEqual([]);
  const before = reads(api);
  await dialog(page).getByLabel(av.called).check();
  await send.dblclick();
  await expect(notice(page, fr.outcome.agentValidated)).toBeVisible();
  await expect.poll(() => reads(api)).toBeGreaterThan(before);
  await expect(card(page)).toContainText(/Validée par Nadia B\. à 09\sh\s16/);
  await expect(card(page)).toContainText(av.awaitingProof);
  await expect(button(page, av.validate)).toHaveCount(0);
  expect(writes(api).map((c) => [c.path, c.body])).toEqual([
    [`/v1/parcels/${P1}/delivery-validation`, { request_id: REQUEST }],
  ]);
  expect(api.unexpected).toEqual([]);
});

for (const role of ["operations", "admin"]) {
  test(`T15 LIV-07 R209 the ${role} may validate`, async ({ page }) => {
    await openWaiting(page, { role });
    await confirm(page);
    await expect(notice(page, fr.outcome.agentValidated)).toBeVisible();
  });
}

for (const role of ["logistics", "customer_service"]) {
  test(`T15 LIV-07 R209 the ${role} sees the request and no button`, async ({ page }) => {
    const api = await openWaiting(page, { role });
    await expect(card(page)).toContainText("Sami T.");
    await expect(button(page, av.validate)).toHaveCount(0);
    expect(writes(api)).toEqual([]);
  });
}

for (const [name, over, texts] of [
  ["closed with no validation", { agent_validation: request({ open: false }) }, [av.over]],
  [
    "used",
    {
      status: "handed_over" as const,
      delivery_mission: null,
      agent_validation: request({ ...validated, used_at: "2026-12-23T08:20:00Z" }),
    },
    ["Validée par Nadia B.", av.used],
  ],
  [
    "validated but the delivery ended",
    {
      status: "delivery_failed" as const,
      delivery_mission: null,
      agent_validation: request(validated),
    },
    ["Validée par Nadia B.", av.over],
  ],
] as const) {
  test(`T15 LIV-07 a request ${name} is told, with no button`, async ({ page }) => {
    await openWaiting(page, { parcel: waiting(over) });
    for (const text of texts) await expect(card(page)).toContainText(text);
    await expect(button(page, av.validate)).toHaveCount(0);
  });
}

test("T15 LIV-07 no request, no card", async ({ page }) => {
  await openParcel(page);
  await expect(card(page)).toHaveCount(0);
});

test("T15 LIV-07 requestOver: the notice, and the parcel read again", async ({ page }) => {
  const api: Api = await openWaiting(page, {
    act: () => {
      api.state.parcel = waiting({ agent_validation: request({ open: false }) });
      return refusal(409, "STATE_CONFLICT", "requestOver", "request");
    },
  });
  const before = reads(api);
  await confirm(page);
  await expect(notice(page, fr.outcome.requestOver)).toBeVisible();
  await expect(dialog(page)).toHaveCount(0);
  await expect.poll(() => reads(api)).toBeGreaterThan(before);
  await expect(card(page)).toContainText(av.over);
  await expect(page.locator("main")).not.toContainText("SERVER TEXT");
});

for (const [name, reply, text] of [
  ["404", apiError(404, "NOT_FOUND"), fr.outcome.notFound],
  ["403", apiError(403, "ACCESS_DENIED"), fr.outcome.forbidden],
] as const) {
  test(`T15 LIV-07 answer ${name}: the notice, and the parcel read again`, async ({ page }) => {
    const api = await openWaiting(page, { act: () => reply });
    const before = reads(api);
    await confirm(page);
    await expect(notice(page, text)).toBeVisible();
    await expect.poll(() => reads(api)).toBeGreaterThan(before);
  });
}

test("T15 LIV-07 no network: said in the dialog, the parcel read again, the same request goes again", async ({
  page,
}) => {
  const api = await openWaiting(page, { act: (_, n) => (n === 0 ? "abort" : ok()) });
  const before = reads(api);
  await confirm(page);
  await expect(dialog(page)).toContainText("ne répond pas");
  await expect.poll(() => reads(api)).toBeGreaterThan(before);
  await dialog(page).getByRole("button", { name: av.submit }).click();
  await expect(notice(page, fr.outcome.agentValidated)).toBeVisible();
  expect(writes(api).map((c) => c.body)).toEqual(Array(2).fill({ request_id: REQUEST }));
});

test("T15 LIV-07 a 401 goes to sign-in", async ({ page }) => {
  const api: Api = await openWaiting(page, {
    act: () => {
      api.me = null;
      return apiError(401, "AUTH_REQUIRED");
    },
  });
  await confirm(page);
  await expect(page).toHaveURL(/\/fr\/connexion/);
});

test("T15 LIV-07 R401 the alert leads to the queue, and alert.created reads again", async ({
  page,
}) => {
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket("**/v1/live", (ws) => void sockets.push(ws));
  const api = await setup(page, { role: "agent" });
  await page.goto(`/fr/colis/${P1}`);
  await expect(page.locator("main h1")).toHaveText("FG-7K4M-2QXP-1");
  await expect.poll(() => sockets.length).toBe(1);
  const at = "2026-12-23T08:12:00Z";
  const send = (frame: object) => sockets.at(-1)!.send(JSON.stringify({ at, ...frame }));
  const alert = (id: string) =>
    send({
      type: "event",
      id,
      name: "alert.created",
      data: {
        alert_id: id,
        kind: "agentValidationRequested",
        rule: "R401",
        recipient_role: "agent",
        driver_id: null,
        order_id: ORDER,
        tracking_number: "FG-7K4M-2QXP",
        created_at: at,
      },
    });
  send({ type: "ready", heartbeat_seconds: 25 });
  let before = reads(api);
  api.state.parcel = waiting();
  alert("00000000-0000-4000-8000-000000000001");
  await expect.poll(() => reads(api)).toBeGreaterThan(before);
  await expect(card(page)).toBeVisible();
  const tray = page.getByRole("list", { name: "Alertes" });
  await expect(tray).toContainText("Commande FG-7K4M-2QXP : le livreur attend votre validation");
  await tray.getByRole("link", { name: /Voir les colis à valider/ }).click();
  await expect(page).toHaveURL(/\/fr\/colis\?file=agent_validation$/);
  await expect(page.getByRole("link", { name: "À valider (1)" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  const queueReads = () => api.calls.filter((c) => c.search === "?queue=agent_validation").length;
  await expect.poll(queueReads).toBeGreaterThan(0);
  before = queueReads();
  alert("00000000-0000-4000-8000-000000000002");
  await expect.poll(queueReads).toBeGreaterThan(before);
});

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`T15 LIV-07 the queue, the card and the dialog in ${locale.code} at ${viewport.width}px: axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const texts = messages[locale.code].backoffice.parcels;
      const api = await setup(page, { role: "agent", rows: [WAITING_ROW], parcel: waiting() });
      await page.goto(`/${locale.code}/colis?file=agent_validation`);
      await expect(page.getByText("FG-7K4M-2QXP-1")).toBeVisible();
      // All seven tabs are on screen.
      const tabs = page.getByRole("navigation", { name: texts.tabs.label }).getByRole("link");
      await expect(tabs).toHaveCount(7);
      for (const tab of await tabs.all()) await expect(tab).toBeInViewport({ ratio: 1 });
      await checkPage(page, locale);
      await page.goto(`/${locale.code}/colis/${P1}`);
      await expect(card(page, locale.code)).toBeVisible();
      await checkPage(page, locale);
      await button(page, texts.agentValidation.validate).click();
      await expect(dialog(page)).toBeVisible();
      await checkPage(page, locale);
      expect(api.unexpected).toEqual([]);
    });
  }
}

// ---- R208 (RA9): the merchant accepts the price of the measured weight --------------------------------------------------------

const price = (status: "pending" | "refused" | "accepted") => ({
  status,
  previous_total_millimes: 9500,
  total_millimes: 14_500,
  asked_at: "2026-12-21T14:00:00Z",
  answered_at: status === "pending" ? null : "2026-12-22T08:00:00Z",
});
/** A parcel at the depot, 6,2 kg for 2 declared, with its price at `status`. */
const weighed = (status: "pending" | "refused" | "accepted") =>
  detail({
    status: "at_depot",
    attempts: 0,
    last_failure: null,
    next_action:
      status === "pending" ? "awaitMerchant" : status === "refused" ? "decideReturn" : "newAttempt",
    weight_measured_g: 6200,
    weight_over_tolerance: true,
    weight_price: price(status),
  });
const PRICE_ROW = row(P1, "FG-7K4M-2QXP-1", {
  status: "at_depot",
  attempts: 0,
  last_failure: null,
  next_action: "awaitMerchant",
});
const weightCard = (page: Page) => page.locator("section[aria-labelledby='parcel-weight']");

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`R208 RA9 the tab and the waiting parcel in ${locale.code} at ${viewport.width}px: texts, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const texts = messages[locale.code].backoffice.parcels;
      const api = await setup(page, { rows: [PRICE_ROW], parcel: weighed("pending") });
      await page.goto(`/${locale.code}/colis?file=price_answer`);
      const tab = page.getByRole("link", { name: new RegExp(texts.tabs.price_answer) });
      await expect(tab).toHaveAttribute("aria-current", "page");
      await expect(tab).toContainText("(3)");
      await expect(tab).toBeInViewport({ ratio: 1 });
      await expect(page.getByText(texts.next.awaitMerchant)).toBeVisible();
      expect(api.calls.filter((c) => c.path === "/v1/parcels").at(-1)?.search).toBe(
        "?queue=price_answer",
      );
      await checkPage(page, locale);
      await page.goto(`/${locale.code}/colis/${P1}`);
      await expect(page.getByText(texts.action.explain.awaitMerchant)).toBeVisible();
      await expect(weightCard(page)).toContainText(texts.price.pendingHint);
      await expect(weightCard(page)).toContainText(/9[.,]500/);
      await expect(weightCard(page)).toContainText(/14[.,]500/);
      await expect(weightCard(page)).toContainText(texts.weight.merchantNote);
      await expect(weightCard(page)).not.toContainText(texts.weight.gap);
      await checkPage(page, locale);
      expect(api.unexpected).toEqual([]);
    });
  }
}

test("R208 RA9 a refused price says what staff can do, and offers the return", async ({ page }) => {
  await openParcel(page, { parcel: weighed("refused") });
  await expect(page.getByText(fr.action.explain.priceRefused)).toBeVisible();
  await expect(page.getByText(fr.action.proposed)).toHaveCount(0);
  await expect(weightCard(page)).toContainText("Nouveau prix refusé par le marchand le");
  await expect(weightCard(page)).toContainText(fr.price.refusedHint);
  await expect(button(page, fr.action.return)).toBeVisible();
});

test("R208 RA9 an accepted price is one quiet line with the amount", async ({ page }) => {
  await openParcel(page, { parcel: weighed("accepted") });
  await expect(weightCard(page)).toContainText(/Nouveau prix de 14,500\sTND accepté le/);
  await expect(weightCard(page)).not.toContainText(fr.price.pendingHint);
});

test("R208 RA9 after a weighing the parcel is read again and shows the wait", async ({ page }) => {
  const api: Api = await openParcel(page, {
    parcel: detail({ status: "at_depot", next_action: "newAttempt" }),
    act: () => {
      api.state.parcel = weighed("pending");
      return ok();
    },
  });
  await expect(weightCard(page)).toContainText(fr.weight.merchantNote);
  await expect(weightCard(page)).not.toContainText(fr.price.pendingHint);
  await weightCard(page).getByRole("textbox").fill("6,2");
  await button(page, fr.weight.submit).click();
  await expect(weightCard(page)).toContainText(fr.price.pendingHint);
  await expect(weightCard(page)).toContainText("En attente du marchand depuis le");
  expect(writes(api)).toHaveLength(1);
});

// Pictures for the review, when asked for: SHOTS=/some/folder.
test("R208 RA9 screenshots", async ({ browser }) => {
  const dir = process.env.SHOTS;
  test.skip(!dir, "set SHOTS to a folder");
  const shot = async (name: string, path: string, locale: "fr" | "ar", width: number) => {
    const context = await browser.newContext({
      viewport: { width, height: width === 360 ? 800 : 900 },
      deviceScaleFactor: 2,
      baseURL: test.info().project.use.baseURL,
    });
    const page = await context.newPage();
    await setup(page, { rows: [PRICE_ROW], parcel: weighed("pending") });
    await page.goto(`/${locale}${path}`);
    await expect(page.locator("main h1")).toBeVisible();
    await expect(page.getByText("FG-7K4M-2QXP-1").first()).toBeVisible();
    await page.screenshot({ path: `${dir}/${name}.png`, fullPage: true });
    await context.close();
  };
  for (const [locale, width] of [
    ["fr", 1440],
    ["ar", 1440],
    ["fr", 360],
  ] as const) {
    await shot(`ra9-bo-tab-${locale}-${width}`, "/colis?file=price_answer", locale, width);
    await shot(`ra9-bo-parcel-pending-${locale}-${width}`, `/colis/${P1}`, locale, width);
  }
});

// Pictures for the review, when asked for: SHOTS=/some/folder.
test("T15 LIV-07 screenshots", async ({ browser }) => {
  const dir = process.env.SHOTS;
  test.skip(!dir, "set SHOTS to a folder");
  const shot = async (
    name: string,
    path: string,
    options: Parameters<typeof setup>[1],
    { width = 1440, height = 900, open = false, locale = "fr" as "fr" | "ar" } = {},
  ) => {
    const context = await browser.newContext({
      viewport: { width, height },
      deviceScaleFactor: 2,
      baseURL: test.info().project.use.baseURL,
    });
    const page = await context.newPage();
    await setup(page, { role: "agent", rows: [WAITING_ROW], ...options });
    await page.goto(`/${locale}${path}`);
    await expect(page.locator("main h1")).toBeVisible();
    await expect(page.getByText("FG-7K4M-2QXP-1").first()).toBeVisible();
    if (open) {
      const texts = messages[locale].backoffice.parcels.agentValidation;
      await button(page, texts.validate).click();
      await expect(dialog(page)).toBeVisible();
    }
    await page.screenshot({ path: `${dir}/${name}.png`, fullPage: !open });
    await context.close();
  };
  await shot("A08-a-valider-fr", "/colis?file=agent_validation", {});
  await shot("colis-validation-fr", `/colis/${P1}`, { parcel: waiting() });
  await shot("colis-validation-ar", `/colis/${P1}`, { parcel: waiting() }, { locale: "ar" });
  await shot("colis-validation-dialogue-fr", `/colis/${P1}`, { parcel: waiting() }, { open: true });
  await shot("colis-validee-fr", `/colis/${P1}`, {
    parcel: waiting({ agent_validation: request(validated) }),
  });
  await shot(
    "colis-validation-phone-fr",
    `/colis/${P1}`,
    { parcel: waiting() },
    { width: 360, height: 800 },
  );
});

// WA5: a driver who disappeared still has parcels (tab `to_recover`).

const RECOVER_FROM = { driver_id: "7c1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0e01", name: "Karim T." };
const flagged = (over: Partial<Detail> = {}) =>
  detail({
    recover_from: RECOVER_FROM,
    next_action: "recover",
    last_failure: null,
    deadline_at: null,
    ...over,
  });
const AWAY = [
  row(P1, "FG-7K4M-2QXP-1", { next_action: "recover", last_failure: null, deadline_at: null }),
  row(P2, "FG-A1VK-2RMJ-1", { status: "returning", next_action: "recover", deadline_at: null }),
];

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`WA5 BO-08 the parcels to recover in ${locale.code} at ${viewport.width}px: tab, step, no scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const api = await setup(page, { rows: AWAY });
      await page.goto(`/${locale.code}/colis?file=to_recover`);
      const next = messages[locale.code].backoffice.parcels.next.recover;
      await expect(page.locator("main tbody").getByText(next).first()).toBeVisible();
      await expect(page.locator("main nav a[aria-current=page]")).toContainText(
        messages[locale.code].backoffice.parcels.tabs.to_recover,
      );
      await checkPage(page, locale);
      expect(api.calls.some((c) => c.search === "?queue=to_recover")).toBe(true);
    });

    test(`WA5 BO-08 a flagged parcel page in ${locale.code} at ${viewport.width}px: no scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await setup(page, { parcel: flagged() });
      await page.goto(`/${locale.code}/colis/${P1}`);
      await expect(page.locator("main").getByText("Karim T.")).toBeVisible();
      await checkPage(page, locale);
    });
  }
}

for (const status of ["taken", "delivery_failed", "returning"] as const) {
  test(`WA5 DR10 a flagged ${status} parcel arrives at the depot, with no retry and no return`, async ({
    page,
  }) => {
    const api = await openParcel(page, { parcel: flagged({ status }) });
    await expect(page.getByRole("link", { name: "Chez Karim T., injoignable" })).toHaveAttribute(
      "href",
      `/fr/livreurs/${RECOVER_FROM.driver_id}`,
    );
    await expect(page.locator("main")).not.toContainText("Aucun échec");
    for (const name of [fr.action.retry, fr.action.return, fr.action.handBack])
      await expect(button(page, name)).toHaveCount(0);
    await expect(button(page, fr.loss.declare)).toBeVisible();
    await button(page, "Arrivé au dépôt").click();
    await expect(notice(page, fr.outcome.recovered)).toBeVisible();
    expect(writes(api).map((c) => [c.path, c.body])).toEqual([
      [`/v1/parcels/${P1}/depot`, { from: status }],
    ]);
  });
}

test("WA5 T18 a retry refused because the parcel is to recover has its text", async ({ page }) => {
  await openParcel(page, {
    act: () => refusal(409, "STATE_CONFLICT", "toRecover"),
  });
  await button(page, "Nouvel essai").click();
  await dialog(page).getByRole("button", { name: "Lancer un nouvel essai" }).click();
  await expect(
    notice(page, messages.fr.backoffice.incidents.deliveries.outcome.toRecover),
  ).toBeVisible();
});

import { type Page, type Route } from "@playwright/test";
import type { components } from "@fastgo/contract";
import { expect, offContract, test } from "./contract";
import { NOTIFICATIONS, apiError, uuid } from "./contract-fixtures";
import { LOCALES, VIEWPORTS, checkPage } from "./helpers";

/**
 * RC1 (ESP-04, SUI-05, CMD-08 for merchants): /pro/commandes on the API adapter. Every /v1 call is
 * answered here with page.route: no API runs. Fake names, amounts and codes.
 */

type S = components["schemas"];
type Order = S["Order"];
type Reply = { status: number; body?: unknown };

/** 22 December 2026, 10:30 in Tunis: the last 30 days are 23 November to 22 December. */
const NOW = new Date("2026-12-22T09:30:00Z");
const COMPANY = uuid(1);
const PHOTO_ID = uuid(61);
const SIGNATURE_ID = uuid(62);
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

const codeOf = (n: number) => `FG-${String(1000 + n)}-TEST`;

const order = (n: number, over: Partial<Order> = {}): Order => ({
  id: uuid(2000 + n),
  tracking_number: codeOf(n),
  address_unconfirmed: false,
  departure: { zone_id: uuid(11), zone_name: "Tunis" },
  arrival: { zone_id: uuid(12), zone_name: "Sfax" },
  pickup_slot: { start_at: "2026-12-21T08:00:00Z", end_at: "2026-12-21T10:00:00Z" },
  status: "confirmed",
  service: "express",
  payment_mode: "account",
  freight_payer: "sender",
  total_millimes: 9_500,
  cod_total_millimes: 0,
  lines: [{ kind: "base", unit_millimes: 9_500, count: 1, millimes: 9_500 }],
  // Newest first by n.
  created_at: new Date(Date.parse("2026-12-20T10:00:00Z") - n * 3_600_000).toISOString(),
  eta_at: "2026-12-22T12:00:00Z",
  sender: { name: "Boutique Test", phone: "+21620000011", address: "5 Rue A", city: "Tunis" },
  recipient: { name: `Client Test ${n}`, phone: "+21698000002", address: "2 Rue B", city: "Sfax" },
  parcels: [
    {
      id: uuid(3000 + n),
      index: 1,
      barcode: `BC-${n}`,
      type: "medium",
      weight_declared_g: 1500,
      weight_measured_g: null,
      proof_level: "codeOrPhotoWithPosition",
      proof_at: null,
      status: "to_collect",
      attempts: 0,
      cod_millimes: 0,
    },
  ],
  loss_reported: false,
  cancel: null,
  cancel_option: { option: "free", fee_millimes: null, travel_fees_millimes: 0 },
  fragile: false,
  ...over,
});

const withCod = (n: number, cod: number, over: Partial<Order> = {}) => {
  const base = order(n, over);
  return {
    ...base,
    cod_total_millimes: cod,
    parcels: base.parcels.map((p) => ({ ...p, cod_millimes: cod })),
  };
};

const delivered = (n: number) => {
  const base = withCod(n, 48_500, {
    status: "delivered",
    cancel_option: { option: "none", fee_millimes: null },
  });
  return {
    ...base,
    parcels: base.parcels.map((p) => ({
      ...p,
      status: "handed_over" as const,
      proof_at: "2026-12-20T11:00:00Z",
    })),
  };
};

const OLD = order(99, {
  created_at: "2025-03-01T08:00:00Z",
  status: "delivered",
  recipient: { name: "Ancienne Cliente", phone: "+21698000009", address: "9 Rue C", city: "Sfax" },
  cancel_option: { option: "none", fee_millimes: null },
});

const utcDay = (iso: string) => iso.slice(0, 10);

type Options = { orders?: Order[]; role?: "admin" | "user"; kind?: "merchant" | "customer" };

/** A fake /v1 that filters the list the way the API does (from, to, tracking), in pages of `size`. */
async function fakeApi(
  page: Page,
  { orders = [order(1)], role = "admin", kind = "merchant" }: Options = {},
) {
  const state = {
    orders,
    size: 100,
    proofs: null as S["OrderProofs"]["items"] | null,
    next: new Map<string, Reply[]>(),
    calls: [] as { method: string; path: string; search: URLSearchParams; body: unknown }[],
  };
  const merchant = kind === "merchant";
  await page.clock.setFixedTime(NOW);
  await page.addInitScript(
    (session) => {
      if (sessionStorage.getItem("seeded")) return;
      sessionStorage.setItem("seeded", "1");
      localStorage.setItem("fg.mock.session", JSON.stringify(session));
    },
    {
      accountId: COMPANY,
      userId: COMPANY,
      role: merchant ? role : null,
      kind,
      contract: merchant ? "validated" : null,
      phoneVerified: true,
      maskedPhone: "+216 20 ••• 011",
    },
  );

  const answer = (method: string, url: URL): Reply => {
    const path = url.pathname;
    const ok = (body: unknown) => ({ status: 200, body });
    if (path === "/v1/me")
      return ok({
        account_id: COMPANY,
        user_id: COMPANY,
        kind,
        role: merchant ? role : null,
        contract: merchant ? "validated" : null,
        phone_verified: true,
        email_verified: false,
        name: "Boutique Test",
        phone: "+21620000011",
        email: null,
        google: false,
        locale: "fr",
        notifications: NOTIFICATIONS,
        suspended: false,
      });
    if (method === "GET" && path === "/v1/orders") {
      const q = url.searchParams;
      const rows = state.orders.filter(
        (o) =>
          (!q.get("tracking") || o.tracking_number === q.get("tracking")) &&
          (!q.get("from") || utcDay(o.created_at) >= q.get("from")!) &&
          (!q.get("to") || utcDay(o.created_at) <= q.get("to")!),
      );
      const start = Number(q.get("cursor") ?? "0");
      const end = start + Math.min(state.size, Number(q.get("limit") ?? "100"));
      return ok({
        items: rows.slice(start, end),
        next_cursor: end < rows.length ? String(end) : null,
      });
    }
    const found = state.orders.find((o) => path.startsWith(`/v1/orders/${o.id}`));
    if (found && path === `/v1/orders/${found.id}`) return ok({ ...found, events: [] });
    if (found && path.endsWith("/proofs")) return ok({ items: state.proofs ?? [] });
    if (found && method === "POST" && path.endsWith("/cancel")) {
      const fee = found.cancel_option.option === "withFee" ? "applies" : "none";
      const canceled: Order = {
        ...found,
        status: "canceled",
        cancel: {
          at: "2026-12-22T09:30:00Z",
          fee,
          fee_millimes: found.cancel_option.fee_millimes,
        },
        cancel_option: { option: "none", fee_millimes: null, travel_fees_millimes: 0 },
      };
      state.orders = state.orders.map((o) => (o.id === found.id ? canceled : o));
      return ok({ status: "canceled", fee });
    }
    const tracked = state.orders.find((o) => path === `/v1/tracking/${o.tracking_number}`);
    if (tracked)
      return ok({
        status: tracked.status,
        eta_at: tracked.eta_at,
        history: [
          { status: "received", at: tracked.created_at },
          { status: tracked.status, at: "2026-12-20T11:00:00Z" },
        ],
        from_city: "Tunis",
        to_city: "Sfax",
        parcel_count: tracked.parcels.length,
        parcel_outcomes: tracked.parcels.map((p) => p.status),
      });
    return { status: 501 };
  };

  await page.route("**/v1/**", async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    state.calls.push({
      method,
      path: url.pathname,
      search: url.searchParams,
      body: request.postData() ? JSON.parse(request.postData()!) : null,
    });
    if (url.pathname.startsWith("/v1/proofs/")) {
      return route.fulfill({
        status: 200,
        contentType: "image/png",
        body: PNG,
        headers: offContract("png bytes of getProofImage: the checker cannot read a binary body"),
      });
    }
    const reply = state.next.get(`${method} ${url.pathname}`)?.shift() ?? answer(method, url);
    return route.fulfill({
      status: reply.status,
      contentType: "application/json",
      body: reply.body === undefined ? undefined : JSON.stringify(reply.body),
    });
  });

  const calls = (method: string, path: string) =>
    state.calls.filter((c) => c.method === method && c.path === path);
  return { state, calls, lists: () => calls("GET", "/v1/orders") };
}

const main = (page: Page) => page.getByRole("main");
/** The one after the entry of the same name in the space nav. */
const backLink = (page: Page) =>
  main(page).getByRole("link", { name: "Commandes", exact: true }).last();
const rows = (page: Page) => main(page).locator("tbody tr");
const rowOfCode = (page: Page, code: string) => rows(page).filter({ hasText: code });
const search = async (page: Page, text: string) => {
  await page.getByRole("searchbox").fill(text);
  await page.getByRole("button", { name: "Rechercher" }).click();
};

test("ESP-04: the list reads the last 30 days and shows the merchant's columns", async ({
  page,
}) => {
  const api = await fakeApi(page, { orders: [order(1), withCod(2, 48_500), OLD] });
  await page.goto("/fr/pro/commandes");
  await expect(rows(page)).toHaveCount(2);
  expect(api.lists()[0]!.search.get("from")).toBe("2026-11-22");
  expect(api.lists()[0]!.search.get("to")).toBe("2026-12-22");
  await expect(page.getByRole("combobox")).toHaveValue("");
  await expect(page.locator("select option").first()).toHaveText("30 derniers jours");
  await expect(page.locator("select option")).toHaveCount(25);
  await expect(rowOfCode(page, codeOf(2))).toContainText(/48,500\sTND/);
  await expect(rowOfCode(page, codeOf(1))).toContainText("Aucun");
  await expect(main(page).getByRole("link", { name: "Importer" })).toHaveAttribute(
    "href",
    "/fr/pro/import",
  );
  await expect(main(page).getByRole("link", { name: "Nouvelle commande" })).toHaveAttribute(
    "href",
    "/fr/commander",
  );
  await expect(page.getByRole("searchbox")).toHaveAccessibleDescription(/numéro de suivi complet/);
  await expect(
    page.getByRole("navigation").getByRole("link", { name: "Commandes", exact: true }),
  ).toHaveAttribute("aria-current", "page");
});

test("ESP-04: status chip, month and search by name, all kept in the URL", async ({ page }) => {
  const november = order(3, { created_at: "2026-10-31T23:30:00Z" });
  const api = await fakeApi(page, { orders: [order(1), delivered(2), november] });
  await page.goto("/fr/pro/commandes");
  await expect(page.getByRole("link", { name: "En cours (1)" })).toBeVisible();
  await page.getByRole("link", { name: "Livrées" }).click();
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText(codeOf(2));
  // Each control starts from what the URL says: wait for one change before the next.
  await page.getByRole("link", { name: "Toutes" }).click();
  await expect(rows(page)).toHaveCount(2);
  await page.getByRole("combobox").selectOption("2026-11");
  await expect(page).toHaveURL(/mois=2026-11/);
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText(codeOf(3));
  expect(api.lists().at(-1)!.search.get("from")).toBe("2026-10-31");
  expect(api.lists().at(-1)!.search.get("to")).toBe("2026-11-30");
  await page.getByRole("combobox").selectOption("");
  await expect(rows(page)).toHaveCount(2);
  await search(page, "client test 2");
  await expect(page).toHaveURL(/q=client/);
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText("Client Test 2");
});

test("ESP-04: a full tracking number finds an order outside the period", async ({ page }) => {
  const api = await fakeApi(page, { orders: [order(1), OLD] });
  await page.goto("/fr/pro/commandes");
  await expect(rows(page)).toHaveCount(1);
  await search(page, OLD.tracking_number.toLowerCase());
  await expect(rowOfCode(page, OLD.tracking_number)).toContainText("Ancienne Cliente");
  await expect(rows(page)).toHaveCount(1);
  expect(api.lists().at(-1)!.search.get("tracking")).toBe(OLD.tracking_number);
});

test("ESP-04: a number typed without dashes is found too, and an unknown one says no result", async ({
  page,
}) => {
  await fakeApi(page, { orders: [OLD] });
  await page.goto("/fr/pro/commandes");
  await expect(main(page)).toContainText("Aucune commande sur cette période.");
  await search(page, OLD.tracking_number.replaceAll("-", " "));
  await expect(rowOfCode(page, OLD.tracking_number)).toBeVisible();
  await search(page, "FG-0000-NONE");
  await expect(main(page)).toContainText("Aucune commande ne correspond à votre recherche.");
  await expect(main(page)).not.toContainText("Aucune commande sur cette période.");
});

test("ESP-04: every cursor page is read with the period, then 25 rows a page", async ({ page }) => {
  const api = await fakeApi(page, {
    orders: Array.from({ length: 30 }, (_, i) => order(i + 1)),
  });
  api.state.size = 20;
  await page.goto("/fr/pro/commandes");
  await expect(rows(page)).toHaveCount(25);
  const [first, second] = api.lists();
  expect(first!.search.get("cursor")).toBeNull();
  expect(second!.search.get("cursor")).toBe("20");
  expect(second!.search.get("from")).toBe("2026-11-22");
  await expect(main(page)).toContainText("Page 1 sur 2");
  await page.getByRole("link", { name: "Page suivante" }).click();
  await expect(rows(page)).toHaveCount(5);
  await expect(page).toHaveURL(/page=2/);
});

test("ESP-04: an empty period offers to order or import", async ({ page }) => {
  await fakeApi(page, { orders: [OLD] });
  await page.goto("/fr/pro/commandes");
  await expect(
    page.getByRole("heading", { name: "Aucune commande sur cette période." }),
  ).toBeVisible();
  await expect(main(page)).toContainText("Choisissez un autre mois");
  await expect(main(page).getByRole("link", { name: "Commander" })).toHaveAttribute(
    "href",
    "/fr/commander",
  );
  await expect(main(page).getByRole("link", { name: "Importer" })).toHaveCount(2);
});

test("ESP-04: a server error shows the retry view, and retry reads again", async ({ page }) => {
  const api = await fakeApi(page);
  api.state.next.set("GET /v1/orders", [{ status: 500, body: apiError(500) }]);
  await page.goto("/fr/pro/commandes");
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(rows(page)).toHaveCount(1);
});

test("SUI-05: a delivery by code, with the COD and the slip in the page's language", async ({
  page,
}) => {
  const api = await fakeApi(page, { orders: [delivered(1)] });
  api.state.proofs = [
    {
      parcel_id: uuid(3001),
      captured_at: "2026-12-20T11:00:00Z",
      code_verified: true,
      images: [],
    },
  ];
  await page.goto(`/fr/pro/commandes/${codeOf(1)}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Commande");
  await expect(main(page)).toContainText("Code du destinataire vérifié");
  // The order's total in the price card, and the parcel's own.
  await expect(main(page).getByText("Montant COD")).toHaveCount(2);
  await expect(main(page)).toContainText(/48,500\sTND/);
  await expect(main(page).getByRole("link", { name: "Bon de commande" })).toHaveAttribute(
    "href",
    `/v1/orders/${uuid(2001)}/slip?lang=fr`,
  );
  await expect(backLink(page)).toHaveAttribute("href", "/fr/pro/commandes");
  await expect(
    page.getByRole("navigation").getByRole("link", { name: "Commandes", exact: true }),
  ).toHaveAttribute("aria-current", "page");
});

test("SUI-05: a delivery by signature and photo shows both pictures", async ({ page }) => {
  const api = await fakeApi(page, { orders: [delivered(1)] });
  api.state.proofs = [
    {
      parcel_id: uuid(3001),
      captured_at: "2026-12-20T11:00:00Z",
      code_verified: false,
      images: [
        { id: PHOTO_ID, kind: "photo" },
        { id: SIGNATURE_ID, kind: "signature" },
      ],
    },
  ];
  await page.goto(`/fr/pro/commandes/${codeOf(1)}`);
  await expect(main(page)).toContainText("Remise avec signature et photo");
  await expect(main(page).locator("figure img")).toHaveCount(2);
});

test("SUI-05: an order with no COD shows no COD line", async ({ page }) => {
  await fakeApi(page);
  await page.goto(`/fr/pro/commandes/${codeOf(1)}`);
  await expect(main(page)).toContainText("Total TTC");
  await expect(main(page)).not.toContainText("COD");
});

for (const [name, option, fee, body, line] of [
  ["free", "free", null, { accepted_fee: "none" }, "Annulation sans frais."],
  [
    "with a fee",
    "withFee",
    7_500,
    { accepted_fee: "applies", accepted_fee_millimes: 7_500 },
    "Frais d'annulation",
  ],
] as const) {
  test(`CMD-08: cancel ${name}, then the list shows the new state`, async ({ page }) => {
    const api = await fakeApi(page, {
      orders: [order(1, { cancel_option: { option, fee_millimes: fee, travel_fees_millimes: 0 } })],
    });
    await page.goto("/fr/pro/commandes");
    await page.getByRole("link", { name: `Suivre la commande ${codeOf(1)}` }).click();
    await page.getByRole("button", { name: "Annuler la commande" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Oui, annuler" }).click();
    await expect(main(page)).toContainText("Commande annulée");
    await expect(main(page)).toContainText(line);
    expect(api.calls("POST", `/v1/orders/${uuid(2001)}/cancel`)[0]!.body).toEqual(body);
    await backLink(page).click();
    await expect(rowOfCode(page, codeOf(1))).toContainText("Annulée");
  });
}

test("CMD-08 ESP-06: after the pickup a merchant goes to a claim of its own space", async ({
  page,
}) => {
  await fakeApi(page, {
    orders: [
      order(1, {
        status: "picked_up",
        cancel_option: { option: "claimOnly", fee_millimes: null },
      }),
    ],
  });
  await page.goto(`/fr/pro/commandes/${codeOf(1)}`);
  for (const name of ["Ouvrir une réclamation", "Signaler un problème"]) {
    await expect(main(page).getByRole("link", { name })).toHaveAttribute(
      "href",
      `/fr/pro/reclamations/nouvelle?commande=${codeOf(1)}`,
    );
  }
  await expect(main(page)).toContainText("Passez par une réclamation");
  await expect(main(page).locator('a[href*="/compte"]')).toHaveCount(0);
});

for (const [name, mode] of [
  ["the API answers an empty list", "empty"],
  ["the API answers 404", "404"],
] as const) {
  test(`EX06 EX07 another company's order (${name}) shows not found, and nothing of it`, async ({
    page,
  }) => {
    const other = order(7);
    const api = await fakeApi(page, { orders: mode === "empty" ? [] : [other] });
    if (mode === "404")
      api.state.next.set(`GET /v1/orders/${other.id}`, [{ status: 404, body: apiError(404) }]);
    await page.goto(`/fr/pro/commandes/${other.tracking_number}`);
    await expect(page.getByRole("heading", { name: "Commande introuvable" })).toBeVisible();
    await expect(main(page)).not.toContainText("Client Test 7");
    await expect(main(page)).not.toContainText(other.tracking_number);
    await expect(backLink(page)).toHaveAttribute("href", "/fr/pro/commandes");
  });
}

test("ESP-04: a member with the user role sees the list", async ({ page }) => {
  await fakeApi(page, { role: "user" });
  await page.goto("/fr/pro/commandes");
  await expect(rows(page)).toHaveCount(1);
});

test("ESP-04: a customer who opens /pro/commandes is sent to their own space", async ({ page }) => {
  const api = await fakeApi(page, { kind: "customer" });
  await page.goto("/fr/pro/commandes");
  await page.waitForURL(/\/fr\/compte$/);
  expect(api.lists().filter((c) => c.search.has("from"))).toEqual([]);
});

test("ESP-04: a 401 goes to sign-in with the way back", async ({ page }) => {
  const api = await fakeApi(page);
  api.state.next.set("GET /v1/orders", [{ status: 401, body: apiError(401) }]);
  await page.goto("/fr/pro/commandes?statut=livrees");
  await page.waitForURL(/\/fr\/connexion\?next=%2Fpro%2Fcommandes%3Fstatut%3Dlivrees$/);
});

const ALL_LOCALES = [...LOCALES, { code: "en", dir: "ltr" }];
const PAGES = [
  ["list", "", [order(1), withCod(2, 48_500), delivered(3)]],
  ["detail", `/${codeOf(3)}`, [delivered(3)]],
  ["empty", "", []],
] as const;

for (const locale of ALL_LOCALES) {
  for (const viewport of VIEWPORTS) {
    for (const [name, path, orders] of PAGES) {
      test(`ESP-04 SUI-05 page check: ${name} ${locale.code} at ${viewport.width}`, async ({
        page,
      }) => {
        await page.setViewportSize(viewport);
        const api = await fakeApi(page, { orders: [...orders] });
        api.state.proofs = [
          {
            parcel_id: uuid(3003),
            captured_at: "2026-12-20T11:00:00Z",
            code_verified: false,
            images: [
              { id: PHOTO_ID, kind: "photo" },
              { id: SIGNATURE_ID, kind: "signature" },
            ],
          },
        ];
        await page.goto(`/${locale.code}/pro/commandes${path}`);
        await expect(
          name === "detail"
            ? main(page).locator("figure img").first()
            : name === "list"
              ? rows(page).first()
              : main(page).getByRole("heading", { level: 2 }),
        ).toBeVisible();
        await checkPage(page, locale, `rc1-${name}-${locale.code}-${viewport.width}`);
      });
    }
  }
}

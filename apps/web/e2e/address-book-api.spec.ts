import { type Page, type Route } from "@playwright/test";
import { expect, test } from "./contract";
import { NOTIFICATIONS, apiError, uuid } from "./contract-fixtures";
import type { components } from "@fastgo/contract";
import { axe, FIRST_CODE, MORNING, noOverflow } from "./helpers";
import {
  openContact,
  fillParcel,
  chooseStandard,
  payAndAccept,
  start,
  textbox,
  fillSender,
  typeAddress,
  addressBox,
} from "./flow";
import { funnelReply, orderFor, ZONES } from "./funnel-api";

/**
 * The address book and saved recipients on the API adapter (#20, 20-e): C08 and the saved pickers
 * of the order flow, behind the `account` flag. Built with NEXT_PUBLIC_API_DOMAINS=auth,orders,pricing,account
 * (playwright.api.config.ts, port 3200). Every /v1 call is answered here with page.route: no API
 * runs. The mock tables are seeded with rows the book must never show (RV-28). Fake names and phones.
 */

type Row = Record<string, unknown>;
type Call = { method: string; path: string; body: Row | null };
type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | "abort";

/** The contract error body for `status`, with a server text the page must never show. */
const err = (status: number, fields: { name: string; reason: string }[] = []) => {
  const body = apiError(status, fields);
  body.error.message = "SERVER TEXT, never shown";
  return body;
};

const ACCOUNT_ID = uuid(1);

const me = {
  account_id: ACCOUNT_ID,
  user_id: ACCOUNT_ID,
  kind: "customer",
  role: null,
  contract: null,
  phone_verified: true,
  email_verified: false,
  password_set: true,
  name: "Nour Hamdi",
  phone: "+21655123456",
  email: null,
  google: false,
  locale: "fr",
  notifications: NOTIFICATIONS,
  suspended: false,
};

const MOCK_ADDRESS_LABEL = "Maison fixture";
const MOCK_RECIPIENT_NAME = "Mock Fixture Recipient";

let seq = 0;
const nextId = () => uuid(1000 + ++seq);

/** A fake /v1 with a stateful book. `fail` lets a test make one route answer something else once. */
async function fakeApi(page: Page, opts: { addresses?: Row[]; recipients?: Row[] } = {}) {
  const state = {
    addresses: opts.addresses ?? [],
    recipients: opts.recipients ?? [],
    calls: [] as Call[],
    orders: [] as Row[],
    next: new Map<string, Reply>(),
  };
  await page.addInitScript(
    ({ label, name, accountId }) => {
      localStorage.setItem(
        "fg.mock.session",
        JSON.stringify({
          accountId,
          userId: accountId,
          role: null,
          kind: "customer",
          contract: null,
          phoneVerified: true,
          maskedPhone: "+216 55 ••• 456",
        }),
      );
      // Mock rows the api screens must never render (RV-28). Keyed objects: readTable returns {} for an array (RV-30).
      localStorage.setItem(
        "fg.mock.addresses",
        JSON.stringify({
          "mock-a": {
            id: "mock-a",
            accountId,
            label,
            text: "Rue Mock 1",
            landmark: "",
          },
        }),
      );
      localStorage.setItem(
        "fg.mock.recipients",
        JSON.stringify({
          "mock-r": {
            id: "mock-r",
            accountId,
            name,
            phone: "+21620000999",
            address: "Rue Mock 2",
            landmark: "",
            locale: "fr",
          },
        }),
      );
    },
    { label: MOCK_ADDRESS_LABEL, name: MOCK_RECIPIENT_NAME, accountId: ACCOUNT_ID },
  );

  await page.route("**/v1/**", async (route: Route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const raw = request.postData();
    const body = raw ? (JSON.parse(raw) as Row) : null;
    state.calls.push({ method: request.method(), path, body });
    const key = `${request.method()} ${path}`;
    const planned = state.next.get(key);
    if (planned) {
      state.next.delete(key);
      if (planned === "abort") return route.abort("failed");
      return route.fulfill({
        status: planned.status,
        headers: planned.headers,
        contentType: "application/json",
        body: planned.body === undefined ? undefined : JSON.stringify(planned.body),
      });
    }
    const reply: { status: number; body?: unknown; headers?: Record<string, string> } =
      funnelReply(key, body) ?? answer(state, request.method(), path, body);
    return route.fulfill({
      status: reply.status,
      headers: reply.headers,
      contentType: "application/json",
      body: reply.body === undefined ? undefined : JSON.stringify(reply.body),
    });
  });
  return {
    state,
    calls: (method: string, path: string) =>
      state.calls.filter((c) => c.method === method && c.path === path),
    plan: (key: string, reply: Reply) => state.next.set(key, reply),
  };
}

function answer(
  state: { addresses: Row[]; recipients: Row[]; orders: Row[] },
  method: string,
  path: string,
  body: Row | null,
): { status: number; body?: unknown; headers?: Record<string, string> } {
  if (method === "GET" && path === "/v1/me") return { status: 200, body: me };
  // The order code (GH-125): the sender phone of these orders is not the account one.
  if (method === "POST" && path === "/v1/phone-checks") {
    const at = (ms: number) => new Date(MORNING.getTime() + ms).toISOString();
    return { status: 202, body: { expires_at: at(300_000), resend_at: at(60_000) } };
  }
  if (method === "POST" && path === "/v1/phone-checks/verify") {
    return {
      status: 200,
      body: {
        phone_check_id: "5b0f6a1e-3c5d-4f43-9a58-2a7b6a0c9d11",
        valid_until: new Date(MORNING.getTime() + 600_000).toISOString(),
      },
    };
  }
  if (path === "/v1/me/addresses") {
    if (method === "GET") return { status: 200, body: state.addresses };
    const row = { id: nextId(), landmark: "", pin: null, ...(body as Row) };
    state.addresses.push(row);
    return { status: 201, body: row };
  }
  if (path === "/v1/me/recipients") {
    if (method === "GET") return { status: 200, body: state.recipients };
    const row = { id: nextId(), locale: "fr", pin: null, ...(body as Row) };
    state.recipients.push(row);
    return { status: 201, body: row };
  }
  const item = /^\/v1\/me\/(addresses|recipients)\/(.+)$/.exec(path);
  if (item) {
    const list = item[1] === "addresses" ? state.addresses : state.recipients;
    const at = list.findIndex((r) => r.id === item[2]);
    if (at < 0) return { status: 404, body: err(404) };
    if (method === "DELETE") {
      list.splice(at, 1);
      return { status: 204 };
    }
    list[at] = { ...list[at], ...(body as Row) };
    return { status: 200, body: list[at] };
  }
  // The confirmation page reads the order list: none to show here.
  if (method === "GET" && path === "/v1/orders") {
    return { status: 200, body: { items: [], next_cursor: null } };
  }
  if (method === "POST" && path === "/v1/orders") {
    state.orders.push(body as Row);
    const recipient = (
      body as { recipient?: Row & { address?: { text?: string; landmark?: string } } }
    ).recipient;
    // N4: a recipient sent with save: true is saved by the server, as the real API does.
    if (recipient?.save === true) {
      state.recipients.push({
        id: nextId(),
        name: recipient.name,
        phone: recipient.phone,
        address: recipient.address?.text ?? "",
        landmark: recipient.address?.landmark ?? "",
        locale: recipient.sms_language ?? "fr",
        pin: null,
      });
    }
    return { status: 201, body: orderFor(body as components["schemas"]["OrderCreate"]) };
  }
  // Not faked by this spec: the contract fixture fails the test on this 501.
  return { status: 501 };
}

const main = (page: Page) => page.locator("main");
// The form has three textboxes (name, address, landmark); the accessible name of the address one carries the required mark.
const textField = (page: Page) =>
  main(page).getByRole("combobox", { name: "Adresse", exact: true });
const OFFICE = {
  id: uuid(501),
  label: "Bureau Lac",
  text: "Avenue Habib Bourguiba",
  landmark: "Face à la poste",
  pin: null,
};
const KARIM = {
  id: uuid(601),
  name: "Karim Sassi",
  phone: "+21622000110",
  address: "Rue Ibn Khaldoun",
  landmark: "2e étage",
  locale: "ar",
  pin: null,
};

/** From the review step to the order sent: the phone code step is answered when it shows. */
async function submitOrder(page: Page) {
  await page.getByRole("button", { name: "Vérifier ma commande" }).click();
  await expect(page).toHaveURL(/\/commander\/verification$/);
  await payAndAccept(page);
  await page.getByRole("button", { name: "Valider la commande" }).click();
  await expect(page).toHaveURL(/\/commander\/(code|confirmation)/);
  if (/\/commander\/code$/.test(page.url())) {
    await page.getByRole("textbox", { name: "Code à 6 chiffres" }).fill(FIRST_CODE);
    await page.getByRole("button", { name: "Vérifier" }).click();
  }
  await expect(page).toHaveURL(/\/commander\/confirmation\?n=FG-/);
}

async function openBook(page: Page) {
  await page.goto("/fr/compte/adresses");
  await expect(main(page).getByRole("heading", { name: "Mes adresses" })).toBeVisible();
}

test("C08: both lists come from the API, never from the mock tables (RV-28)", async ({ page }) => {
  const api = await fakeApi(page, { addresses: [OFFICE], recipients: [KARIM] });
  await openBook(page);
  await expect(main(page).getByText("Bureau Lac")).toBeVisible();
  await expect(main(page).getByText("Karim Sassi")).toBeVisible();
  await expect(main(page).getByText(MOCK_ADDRESS_LABEL)).toHaveCount(0);
  await expect(main(page).getByText(MOCK_RECIPIENT_NAME)).toHaveCount(0);
  // S3: with the flag on, the space nav shows the entry (it is on the page being read).
  await expect(page.getByRole("link", { name: "Adresses", exact: true }).first()).toBeVisible();
  expect(api.calls("GET", "/v1/me/addresses").length).toBeGreaterThan(0);
  expect(api.calls("GET", "/v1/me/recipients").length).toBeGreaterThan(0);
});

test("C08: an empty book shows the empty states, not the mock rows (RV-28)", async ({ page }) => {
  await fakeApi(page);
  await openBook(page);
  await expect(main(page).getByText(MOCK_ADDRESS_LABEL)).toHaveCount(0);
  await expect(main(page).getByText(MOCK_RECIPIENT_NAME)).toHaveCount(0);
  await expect(main(page).getByText("Aucune adresse enregistrée.")).toBeVisible();
});

test("C08: add, edit and delete an address go through POST, PATCH and DELETE", async ({ page }) => {
  const api = await fakeApi(page);
  await openBook(page);
  await main(page).getByRole("button", { name: "Ajouter" }).click();
  await main(page).getByLabel("Nom de l'adresse").fill("Entrepôt");
  await textField(page).fill("5 Rue des Entrepreneurs");
  await main(page).getByLabel("Point de repère (facultatif)").fill("Portail bleu");
  await main(page).getByRole("button", { name: "Enregistrer" }).click();
  await expect(main(page).getByText("Entrepôt")).toBeVisible();
  expect(api.calls("POST", "/v1/me/addresses").map((c) => c.body)).toEqual([
    { label: "Entrepôt", text: "5 Rue des Entrepreneurs", landmark: "Portail bleu", pin: null },
  ]);

  await main(page).getByRole("button", { name: "Modifier Entrepôt" }).click();
  await main(page).getByLabel("Nom de l'adresse").fill("Dépôt");
  await main(page).getByRole("button", { name: "Enregistrer" }).click();
  await expect(main(page).getByText("Dépôt")).toBeVisible();
  const patched = api.state.calls.find((c) => c.method === "PATCH");
  expect(patched?.body).toEqual({
    label: "Dépôt",
    text: "5 Rue des Entrepreneurs",
    landmark: "Portail bleu",
    pin: null,
  });

  await main(page).getByRole("button", { name: "Supprimer Dépôt" }).click();
  await page.getByRole("button", { name: "Oui, supprimer" }).click();
  await expect(main(page).getByText("Dépôt")).toHaveCount(0);
  expect(api.state.calls.some((c) => c.method === "DELETE")).toBe(true);
});

test("CMD-02 C08: a saved address keeps its délégation, and the order form gets it", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await openBook(page);
  await main(page).getByRole("button", { name: "Ajouter" }).click();
  await main(page).getByLabel("Nom de l'adresse").fill("Entrepôt");
  await textField(page).fill("5 Rue des Entrepreneurs");
  await main(page).getByLabel("Délégation").selectOption(ZONES.tunis);
  await main(page).getByRole("button", { name: "Enregistrer" }).click();
  await expect(main(page).getByText("Entrepôt")).toBeVisible();
  expect(api.calls("POST", "/v1/me/addresses")[0]!.body).toMatchObject({ zone_id: ZONES.tunis });

  await page.goto("/fr/commander/expediteur");
  await page.getByLabel("Adresse enregistrée").selectOption({ label: "Entrepôt" });
  await expect(page.getByLabel("Délégation")).toHaveValue(ZONES.tunis);
  await expect(page.getByRole("status").filter({ hasText: "Adresse desservie." })).toBeVisible();
});

test("CMD-02 C08: an address whose délégation was switched off can still be edited", async ({
  page,
}) => {
  const api = await fakeApi(page, { addresses: [{ ...OFFICE, zone_id: uuid(999) }] });
  await openBook(page);
  await main(page).getByRole("button", { name: "Modifier Bureau Lac" }).click();
  await expect(main(page).getByLabel("Délégation")).toHaveValue("");
  await main(page).getByLabel("Nom de l'adresse").fill("Bureau");
  await main(page).getByRole("button", { name: "Enregistrer" }).click();
  await expect(main(page).getByText("Bureau", { exact: true })).toBeVisible();
  expect(api.state.calls.find((c) => c.method === "PATCH")?.body).toMatchObject({ zone_id: null });
});

test("C08: two recipients with the same phone are two rows (the API does not dedup)", async ({
  page,
}) => {
  await fakeApi(page, {
    recipients: [KARIM, { ...KARIM, id: uuid(602), name: "Karim Sassi (bureau)" }],
  });
  await openBook(page);
  await expect(main(page).getByText("Karim Sassi", { exact: true })).toBeVisible();
  await expect(main(page).getByText("Karim Sassi (bureau)")).toBeVisible();
});

test("C08: a 400 on the label shows an inline error on that field and keeps the form open", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await openBook(page);
  await main(page).getByRole("button", { name: "Ajouter" }).click();
  await main(page).getByLabel("Nom de l'adresse").fill("X");
  await textField(page).fill("5 Rue des Entrepreneurs");
  api.plan("POST /v1/me/addresses", {
    status: 400,
    body: err(400, [{ name: "label", reason: "minLength" }]),
  });
  await main(page).getByRole("button", { name: "Enregistrer" }).click();
  await expect(main(page).getByLabel("Nom de l'adresse")).toHaveAttribute("aria-invalid", "true");
  await expect(textField(page)).not.toHaveAttribute("aria-invalid", "true");
  await expect(textField(page)).toHaveValue("5 Rue des Entrepreneurs");
  await expect(page.locator("body")).not.toContainText("SERVER TEXT");
});

test("C08: a 5xx or a cut connection on save keeps the form filled and says so", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await openBook(page);
  await main(page).getByRole("button", { name: "Ajouter" }).click();
  await main(page).getByLabel("Nom de l'adresse").fill("Entrepôt");
  await textField(page).fill("5 Rue des Entrepreneurs");
  for (const reply of [{ status: 500, body: err(500) }, "abort"] as Reply[]) {
    api.plan("POST /v1/me/addresses", reply);
    await main(page).getByRole("button", { name: "Enregistrer" }).click();
    await expect(main(page).getByText("L'enregistrement a échoué. Réessayez.")).toBeVisible();
    await expect(main(page).getByLabel("Nom de l'adresse")).toHaveValue("Entrepôt");
    await expect(textField(page)).toHaveValue("5 Rue des Entrepreneurs");
  }
  await expect(page.locator("body")).not.toContainText("SERVER TEXT");
});

test("C08: an entry deleted in another tab answers 404: a plain message and the list reloads (N1)", async ({
  page,
}) => {
  const api = await fakeApi(page, { addresses: [OFFICE] });
  await openBook(page);
  await main(page).getByRole("button", { name: "Supprimer Bureau Lac" }).click();
  // The other tab removed it first.
  api.state.addresses.length = 0;
  await page.getByRole("button", { name: "Oui, supprimer" }).click();
  await expect(
    main(page).getByText("Cette entrée a déjà été supprimée. La liste a été mise à jour."),
  ).toBeVisible();
  await expect(main(page).getByText("Bureau Lac")).toHaveCount(0);
  await expect(main(page).getByText("La suppression a échoué. Réessayez.")).toHaveCount(0);
});

test("C08: editing an entry deleted in another tab says so and reloads", async ({ page }) => {
  const api = await fakeApi(page, { addresses: [OFFICE] });
  await openBook(page);
  await main(page).getByRole("button", { name: "Modifier Bureau Lac" }).click();
  api.state.addresses.length = 0;
  await main(page).getByLabel("Nom de l'adresse").fill("Autre nom");
  await main(page).getByRole("button", { name: "Enregistrer" }).click();
  await expect(
    main(page).getByText("Cette entrée a déjà été supprimée. La liste a été mise à jour."),
  ).toBeVisible();
  await expect(main(page).getByText("Autre nom")).toHaveCount(0);
});

test("C08: if either list fails the whole screen shows the error with retry (RV-28)", async ({
  page,
}) => {
  const api = await fakeApi(page, { addresses: [OFFICE], recipients: [KARIM] });
  api.plan("GET /v1/me/recipients", { status: 500, body: err(500) });
  await page.goto("/fr/compte/adresses");
  await expect(main(page).getByText("Impossible de charger vos adresses.")).toBeVisible();
  await expect(main(page).getByText("Bureau Lac")).toHaveCount(0);
  await expect(main(page).getByText(MOCK_ADDRESS_LABEL)).toHaveCount(0);
  await main(page).getByRole("button", { name: "Réessayer" }).click();
  await expect(main(page).getByText("Bureau Lac")).toBeVisible();
  await expect(main(page).getByText("Karim Sassi")).toBeVisible();
});

test("C08: a 401 goes to sign-in with the page to come back to", async ({ page }) => {
  const api = await fakeApi(page);
  api.plan("GET /v1/me/addresses", { status: 401, body: err(401) });
  await page.goto("/fr/compte/adresses");
  await expect(page).toHaveURL(/\/fr\/connexion\?next=/);
});

test("C08: a 401 on save goes to sign-in and shows no failure message meanwhile; a 403 says access denied (S2)", async ({
  page,
}) => {
  const api = await fakeApi(page);
  // Record whether a failure text is ever on screen (in sessionStorage, which survives the navigation;
  // window.name is emptied by it), and hold the sign-in route back so the old page stays up long
  // enough for the text to show if it were going to.
  await page.addInitScript(() => {
    new MutationObserver((records) => {
      // Only after the test arms it (just before the 401 attempt), and only text new since then: the
      // 403 text of the first attempt is still up when an unrelated change (<title>) lands.
      if (!location.pathname.includes("/compte/") || sessionStorage.getItem("armed") !== "1")
        return;
      const added = records.flatMap((r) =>
        r.type === "characterData" ? [r.target] : [...r.addedNodes],
      );
      for (const node of added) {
        if (!document.body?.contains(node) || node.nodeName === "SCRIPT") continue;
        const text = node.textContent ?? "";
        if (
          text.includes("L'enregistrement a échoué") ||
          text.includes("Vous n'avez pas le droit")
        ) {
          sessionStorage.setItem("failureShown", "1");
        }
      }
    }).observe(document, { childList: true, subtree: true, characterData: true });
  });
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  // The account guard is the only one to leave, inside the app. A page load of sign-in on top of it is
  // a second redirect, which would wipe what the person already types there. Never hold such a load
  // back: the click below waits for it, and both would wait for each other until the time limit.
  const pageLoads: string[] = [];
  await page.route(/\/connexion\?next=/, async (route) => {
    if (route.request().resourceType() === "document") pageLoads.push(route.request().url());
    else await held;
    await route.continue();
  });
  await openBook(page);
  await main(page).getByRole("button", { name: "Ajouter" }).click();
  await main(page).getByLabel("Nom de l'adresse").fill("Entrepôt");
  await textField(page).fill("5 Rue des Entrepreneurs");
  api.plan("POST /v1/me/addresses", { status: 403, body: err(403) });
  await main(page).getByRole("button", { name: "Enregistrer" }).click();
  await expect(
    main(page).getByText("Vous n'avez pas le droit d'effectuer cette action."),
  ).toBeVisible();
  await page.evaluate(() => {
    sessionStorage.setItem("armed", "1");
  });
  api.plan("POST /v1/me/addresses", { status: 401, body: err(401) });
  await main(page).getByRole("button", { name: "Enregistrer" }).click();
  await expect.poll(() => api.calls("POST", "/v1/me/addresses").length).toBe(2);
  // The 401 is answered by the redirect alone: the guard puts its waiting line in place of the book.
  await expect(main(page).getByText("Chargement de votre espace…")).toBeVisible();
  release();
  await expect(page).toHaveURL(/\/fr\/connexion\?next=/, { timeout: 10000 });
  await expect(page.getByRole("button", { name: "Se connecter", exact: true })).toBeVisible();
  expect(pageLoads).toEqual([]);
  // "armed" still read back: the channel survived, so an absent flag means nothing was shown.
  expect(
    await page.evaluate(() => [
      sessionStorage.getItem("armed"),
      sessionStorage.getItem("failureShown"),
    ]),
  ).toEqual(["1", null]);
});

test("C08: axe and 360 px", async ({ page }) => {
  await fakeApi(page, { addresses: [OFFICE], recipients: [KARIM] });
  await page.setViewportSize({ width: 360, height: 800 });
  await openBook(page);
  await expect(main(page).getByText("Karim Sassi")).toBeVisible();
  expect(await noOverflow(page)).toBeLessThanOrEqual(0);
  await main(page).getByRole("button", { name: "Ajouter" }).click();
  await expect(main(page).getByLabel("Nom de l'adresse")).toBeVisible();
  expect(await noOverflow(page)).toBeLessThanOrEqual(0);
  expect(await axe(page)).toEqual([]);
});

test("N2: after sign-out, Back shows no book row, and the book is asked again", async ({
  page,
}) => {
  const api = await fakeApi(page, { addresses: [OFFICE], recipients: [KARIM] });
  api.plan("DELETE /v1/sessions", { status: 204 });
  await openBook(page);
  await expect(main(page).getByText("Bureau Lac")).toBeVisible();
  await page
    .getByRole("button", { name: /Se déconnecter|Déconnexion/ })
    .first()
    .click();
  await expect(page).toHaveURL(/\/fr\/connexion/);
  // The session is gone: the API now refuses the book.
  api.plan("GET /v1/me/addresses", { status: 401, body: err(401) });
  const before = api.calls("GET", "/v1/me/addresses").length;
  await page.goBack();
  await expect(page.locator("body")).not.toContainText("Bureau Lac");
  // S1: the book is asked again after Back (not served from the bfcache). The fetch cache mode itself is
  // not visible to page.route; `NO_STORE` is pinned by address-book.test.ts (reads both lists, after sign-out).
  await expect.poll(() => api.calls("GET", "/v1/me/addresses").length).toBeGreaterThan(before);
  await expect(page.locator("body")).not.toContainText("Karim Sassi");
  const stores = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));
  expect(stores).not.toContain("Bureau Lac");
  expect(stores).not.toContain("Karim Sassi");
});

test("RV-24: picking a saved address and recipient fills the form; the order carries text, no book id; editing the book does not change the order", async ({
  page,
}) => {
  const api = await fakeApi(page, { addresses: [OFFICE], recipients: [KARIM] });
  await start(page);
  // B2: the picker lists the API rows only, never the mock table's row (RV-28).
  await expect(
    page.getByLabel("Adresse enregistrée").locator("option", { hasText: MOCK_ADDRESS_LABEL }),
  ).toHaveCount(0);
  await expect(
    page.getByLabel("Adresse enregistrée").locator("option", { hasText: "Bureau Lac" }),
  ).toHaveCount(1);
  await page.getByLabel("Adresse enregistrée").selectOption({ label: "Bureau Lac" });
  await expect(addressBox(page, "Adresse de collecte")).toHaveValue("Avenue Habib Bourguiba");
  // GH-158: the book stores no délégation, so it is picked by hand and the text stays.
  await expect(page.getByLabel("Délégation")).toHaveValue("");
  await page.getByLabel("Délégation").selectOption(ZONES.tunis);
  await expect(addressBox(page, "Adresse de collecte")).toHaveValue("Avenue Habib Bourguiba");
  await openContact(page);
  await textbox(page, "Votre nom").fill("Yasmine K.");
  await textbox(page, "Téléphone").fill("+216 20 000 000");
  await page.getByLabel("Créneau de collecte").selectOption({ index: 1 });
  await page.getByRole("button", { name: "Continuer" }).click();
  await expect(page).toHaveURL(/\/commander\/destinataire$/);
  await expect(
    page.getByLabel("Destinataire enregistré").locator("option", { hasText: "Karim Sassi" }),
  ).toHaveCount(1);
  await expect(
    page.getByLabel("Destinataire enregistré").locator("option", { hasText: MOCK_RECIPIENT_NAME }),
  ).toHaveCount(0);
  await page.getByLabel("Destinataire enregistré").selectOption({ label: "Karim Sassi" });
  await expect(textbox(page, "Nom du destinataire")).toHaveValue("Karim Sassi");
  await expect(addressBox(page, "Adresse de livraison")).toHaveValue("Rue Ibn Khaldoun");
  await expect(page.getByLabel("Délégation")).toHaveValue("");
  await page.getByLabel("Délégation").selectOption(ZONES.marsa);
  await page.getByRole("button", { name: "Continuer" }).click();
  await fillParcel(page);
  await chooseStandard(page);
  await submitOrder(page);
  await expect.poll(() => api.state.orders.length).toBe(1);
  const sent = JSON.stringify(api.state.orders[0]);
  expect(sent).toContain("Karim Sassi");
  expect(sent).toContain("Avenue Habib Bourguiba");
  expect(sent).not.toContain(KARIM.id);
  expect(sent).not.toContain(OFFICE.id);
  // The book entry changes afterwards: the order the server holds is its own copy.
  await page.goto("/fr/compte/adresses");
  await main(page).getByRole("button", { name: "Modifier Bureau Lac" }).click();
  await main(page).getByLabel("Nom de l'adresse").fill("Bureau Nord");
  await textField(page).fill("99 Rue Nouvelle");
  await main(page).getByRole("button", { name: "Enregistrer" }).click();
  await expect(main(page).getByText("Bureau Nord")).toBeVisible();
  expect(JSON.stringify(api.state.orders[0])).toContain("Avenue Habib Bourguiba");
  expect(JSON.stringify(api.state.orders[0])).not.toContain("99 Rue Nouvelle");
});

test("N4: a recipient saved from an order (save: true) shows in the book on the next visit", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await start(page);
  await fillSender(page);
  await expect(page).toHaveURL(/\/commander\/destinataire$/);
  await typeAddress(page, "Adresse de livraison", "Rue Ibn Khaldoun", ZONES.marsa);
  await textbox(page, "Nom du destinataire").fill("Amel B.");
  await textbox(page, "Téléphone").fill("+216 50 000 000");
  await page.getByRole("checkbox", { name: "Enregistrer ce destinataire" }).check();
  await page.getByRole("button", { name: "Continuer" }).click();
  await fillParcel(page);
  await chooseStandard(page);
  await submitOrder(page);
  await expect.poll(() => api.state.orders.length).toBe(1);
  expect((api.state.orders[0] as { recipient: Row }).recipient.save).toBe(true);
  await openBook(page);
  await expect(main(page).getByText("Amel B.")).toBeVisible();
  expect(api.calls("POST", "/v1/me/recipients")).toHaveLength(0);
});

import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import { LOCALES, VIEWPORTS, checkPage, fakeApi, me } from "./helpers";
import { COLLEAGUE, DRIVER, NOW, alertStore, anAlert, type StaffAlert } from "./alerts-fixtures";
import { FULL as DASH } from "./dashboard-fixtures";
import { ORD_1 } from "./dispatch-fixtures";

// RA7 (BO-01, R407): the kept list of the alerts of staff, against a faked /v1 and /v1/live.

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(NOW);
});

const bell = (page: Page) =>
  page
    .locator("header")
    .getByRole("link", { name: /^Alertes/ })
    .first();
const rows = (page: Page) => page.locator("main li[data-alert]");
const announce = (page: Page) => page.locator("main p[role=status].sr-only");
/** The disclosure of a group of several alerts of one kind and day (BO8). */
const group = (page: Page) => page.locator("main [data-group] button[aria-expanded]");

async function open(page: Page, alerts: StaffAlert[], role = "agent", pageSize = 50) {
  const { store, handler } = alertStore(alerts, pageSize);
  const api = await fakeApi(page, { me: me(role), handlers: [handler] });
  return { store, api };
}

async function fakeLive(page: Page) {
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket("**/v1/live", (ws) => {
    sockets.push(ws);
  });
  let n = 0;
  const send = (frame: unknown) => sockets[sockets.length - 1]!.send(JSON.stringify(frame));
  return {
    sockets,
    ready: async () => {
      await expect.poll(() => sockets.length).toBeGreaterThan(0);
      send({ type: "ready", at: NOW, heartbeat_seconds: 25 });
    },
    event: (name: string, data: Record<string, unknown>) =>
      send({
        type: "event",
        id: `00000000-0000-4000-a000-${String(++n).padStart(12, "0")}`,
        name,
        at: NOW,
        data,
      }),
  };
}

const created = (a: StaffAlert) => ({
  alert_id: a.id,
  kind: a.kind,
  rule: a.rule,
  recipient_role: a.recipient_role,
  driver_id: a.driver?.id ?? null,
  order_id: a.order_id,
  tracking_number: a.tracking_number,
  ticket_ref: a.ticket_ref,
  created_at: a.created_at,
});

test("R407 an alert raised while the person was signed out waits for them at the next sign-in", async ({
  page,
}) => {
  const { store, handler } = alertStore([]);
  const live = await fakeLive(page);
  const api = await fakeApi(page, {
    me: me("agent"),
    dashboard: { status: 200, body: DASH },
    signIn: { status: 201, body: me("agent") },
    handlers: [handler],
  });
  await page.goto("/fr/tableau-de-bord");
  await expect(bell(page)).toHaveAccessibleName("Alertes");
  await page.getByRole("button", { name: "Nadia B." }).click();
  await page.getByRole("button", { name: "Se déconnecter" }).click();
  await expect(page).toHaveURL(/\/fr\/connexion/);

  // Raised on the server meanwhile: no page hears a live event.
  store.alerts.push(anAlert({ kind: "proofMissing", rule: "R407", driver: DRIVER }));

  await page.getByLabel(/E-mail professionnel/).fill("nadia@fastgo.example");
  await page.getByLabel("Mot de passe", { exact: true }).fill("a long password");
  await page.getByLabel(/Code de l'application/).fill("417823");
  await page.getByRole("button", { name: "Se connecter" }).click();
  await expect(bell(page)).toHaveAccessibleName("Alertes, 1 à traiter");
  await expect(page.locator("[data-bell-count]")).toHaveText("1");
  await expect(page.locator("main").getByRole("link", { name: "1 alerte" })).toHaveAttribute(
    "href",
    "/fr/alertes",
  );

  await bell(page).click();
  await expect(page).toHaveURL(/\/fr\/alertes$/);
  await expect(bell(page)).toHaveAttribute("aria-current", "page");
  await expect(page.locator("main h1")).toHaveText("Alertes");
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText(
    "Commande FG-7K4M-2QXP : livreur arrivé depuis longtemps, toujours sans preuve de remise",
  );
  await expect(rows(page)).toContainText("14 h 05 · Sami T.");
  await expect(rows(page)).not.toContainText("R407");
  await expect(rows(page).getByRole("link", { name: /^Voir la commande/ })).toHaveAttribute(
    "href",
    `/fr/commandes/${ORD_1}`,
  );
  expect(live.sockets.length).toBeGreaterThan(0);
  expect(api.unexpected).toEqual([]);
});

test("RA7 handling moves an alert to Traitées with the name and the count falls; it can be reopened", async ({
  page,
}) => {
  const first = anAlert({ created_at: "2026-12-18T13:05:00Z" });
  const second = anAlert({
    tracking_number: "FG-AB12-CD34",
    created_at: "2026-12-17T08:00:00Z",
  });
  const { api } = await open(page, [first, second]);
  await page.goto("/fr/alertes");
  await expect(page.getByRole("button", { name: "À traiter (2)" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page.getByRole("heading", { level: 2 })).toHaveText(["Aujourd'hui", "Hier"]);

  await page.getByRole("button", { name: /^Marquer comme traitée : .*2QXP/ }).click();
  await expect(rows(page)).toHaveCount(1);
  await expect(announce(page)).toHaveText("Alerte marquée comme traitée.");
  await expect(page.getByRole("button", { name: /^Marquer comme traitée : .*CD34/ })).toBeFocused();
  await expect(bell(page)).toHaveAccessibleName("Alertes, 1 à traiter");
  await expect(page.getByRole("button", { name: "À traiter (1)" })).toBeVisible();

  // The last one: the focus goes to the heading.
  await page.getByRole("button", { name: /^Marquer comme traitée/ }).click();
  await expect(page.getByText("Aucune alerte à traiter.")).toBeVisible();
  await expect(page.locator("main h1")).toBeFocused();
  await expect(bell(page)).toHaveAccessibleName("Alertes");
  await expect(page.locator("[data-bell-count]")).toHaveCount(0);

  await page.getByRole("button", { name: "Traitées" }).click();
  await expect(rows(page)).toHaveCount(2);
  await expect(rows(page).first()).toContainText("Traitée par Nadia B., 15 h 30");
  await page.getByRole("button", { name: /^Rouvrir : .*2QXP/ }).click();
  await expect(rows(page)).toHaveCount(1);
  await expect(announce(page)).toHaveText("Alerte rouverte.");
  await expect(bell(page)).toHaveAccessibleName("Alertes, 1 à traiter");
  expect(api.calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([
    { handled: true },
    { handled: true },
    { handled: false },
  ]);
  expect(api.unexpected).toEqual([]);
});

test("RA7 an alert the server closed itself says so and cannot be reopened; a stale reopen is explained", async ({
  page,
}) => {
  const settled = anAlert({ state: "handled", handled_at: "2026-12-18T14:00:00Z" });
  const byColleague = anAlert({
    tracking_number: "FG-AB12-CD34",
    state: "handled",
    handled_at: "2026-12-18T14:00:00Z",
    handled_by: COLLEAGUE,
  });
  const { store } = await open(page, [settled, byColleague]);
  await page.goto("/fr/alertes?etat=traitees");
  await group(page).click();
  await expect(rows(page).filter({ hasText: "2QXP" })).toContainText("Réglée d'elle-même, 15 h 00");
  await expect(page.getByRole("button", { name: /^Rouvrir/ })).toHaveCount(1);

  store.refuse = {
    status: 409,
    body: { error: { fields: [{ name: "handled", reason: "settled" }] } },
  };
  store.alerts.find((a) => a.id === byColleague.id)!.handled_by = null;
  await page.getByRole("button", { name: /^Rouvrir/ }).click();
  const row = rows(page).filter({ hasText: "CD34" });
  await expect(row).toContainText("Cette alerte s'est réglée d'elle-même");
  await expect(row).toContainText("Réglée d'elle-même");
  await expect(page.getByRole("button", { name: /^Rouvrir/ })).toHaveCount(0);
});

test("RA7 the tab and the kind are in the address and survive a reload", async ({ page }) => {
  const gap = anAlert({
    kind: "cashGap",
    rule: "R703",
    order_id: null,
    tracking_number: null,
    state: "handled",
    handled_at: "2026-12-18T14:00:00Z",
    handled_by: COLLEAGUE,
  });
  await open(page, [gap, anAlert()]);
  await page.goto("/fr/alertes");
  await page.getByRole("button", { name: "Toutes" }).click();
  await expect(rows(page)).toHaveCount(2);
  await page.getByLabel("Type d'alerte").selectOption("cashGap");
  await expect(page).toHaveURL(/\?etat=toutes&type=cashGap$/);
  await page.reload();
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText("Écart de caisse à vérifier");
  await expect(page.getByRole("button", { name: "Toutes" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page.getByLabel("Type d'alerte")).toHaveValue("cashGap");
});

test("RA7 a live alert joins the list and the bell; one handled by a colleague leaves the list and the tray", async ({
  page,
}) => {
  const live = await fakeLive(page);
  const { store, api } = await open(page, [anAlert({ tracking_number: "FG-AB12-CD34" })]);
  await page.goto("/fr/alertes");
  await expect(rows(page)).toHaveCount(1);
  await live.ready();

  const fresh = anAlert({ created_at: "2026-12-18T14:20:00Z" });
  store.alerts.push(fresh);
  live.event("alert.created", created(fresh));
  await group(page).click();
  await expect(rows(page)).toHaveCount(2);
  await expect(bell(page)).toHaveAccessibleName("Alertes, 2 à traiter");
  const tray = page.getByRole("list", { name: "Alertes" });
  await expect(tray).toContainText("FG-7K4M-2QXP");

  Object.assign(
    store.alerts.find((a) => a.id === fresh.id)!,
    {
      state: "handled",
      handled_at: NOW,
      handled_by: COLLEAGUE,
    },
  );
  live.event("alert.updated", { alert_id: fresh.id, state: "handled", recipient_role: "agent" });
  await expect(tray).toHaveCount(0);
  await expect(rows(page)).toHaveCount(1);
  await expect(bell(page)).toHaveAccessibleName("Alertes, 1 à traiter");
  expect(api.unexpected).toEqual([]);
});

test("R703 an accountant opens the page and a cash alert leads to the cash desks, a TTN one to the invoices", async ({
  page,
}) => {
  const none = { order_id: null, tracking_number: null, recipient_role: "accountant" as const };
  const { api } = await open(
    page,
    [
      anAlert({ ...none, kind: "cashGap", rule: "R703", driver: DRIVER }),
      anAlert({ ...none, kind: "ttnDown", rule: "R604" }),
    ],
    "accountant",
  );
  await page.goto("/fr/alertes");
  await expect(page.locator("main h1")).toHaveText("Alertes");
  await expect(page.getByRole("link", { name: /^Voir les caisses/ })).toHaveAttribute(
    "href",
    "/fr/caisses",
  );
  await expect(page.getByRole("link", { name: /^Voir les factures/ })).toHaveAttribute(
    "href",
    "/fr/factures",
  );
  expect(api.unexpected).toEqual([]);
});

test("R604 a TTN alert names its invoice or credit note, in the tray and in the list", async ({
  page,
}) => {
  const none = {
    order_id: null,
    tracking_number: null,
    recipient_role: "accountant" as const,
    rule: "R604",
  };
  const rejected = anAlert({
    ...none,
    kind: "ttnRejected",
    document_number: "FAC-2026-0000012",
  });
  const note = anAlert({
    ...none,
    kind: "ttnCreditNoteRejected",
    document_number: "AV-2026-0000003",
  });
  const twice = anAlert({ ...none, kind: "ttnDuplicate", document_number: "FAC-2026-0000014" });
  const refused = anAlert({
    ...none,
    kind: "ttnLookupRefused",
    document_number: "FAC-2026-0000015",
  });
  const live = await fakeLive(page);
  await open(page, [rejected, note, twice, refused], "accountant");
  await page.goto("/fr/alertes");
  const texts = [
    "Facture FAC-2026-0000012 refusée par TTN, à corriger par un avoir",
    "Avoir AV-2026-0000003 refusé par TTN, à vérifier",
    "FAC-2026-0000014 : TTN dit avoir déjà reçu ce document mais ne le retrouve pas, à vérifier auprès de TTN",
    "FAC-2026-0000015 : TTN refuse de dire si ce document lui est parvenu ; il reste en attente, à vérifier auprès de TTN",
  ];
  for (const text of texts) await expect(rows(page).filter({ hasText: text })).toHaveCount(1);
  await expect(
    page.getByRole("button", { name: /^Marquer comme traitée.*AV-2026-0000003/ }),
  ).toHaveCount(1);
  await live.ready();
  live.event("alert.created", { ...created(rejected), document_number: rejected.document_number });
  await expect(page.getByRole("list", { name: /alertes/i }).getByText(texts[0]!)).toBeVisible();
});

test("BO-16 R804 customer service reads a late answer in fr and ar, live too, and opens the claim", async ({
  page,
}) => {
  const late = (over: Partial<StaffAlert> = {}) =>
    anAlert({
      kind: "claimAnswerLate",
      rule: "R804",
      recipient_role: "customer_service",
      order_id: null,
      tracking_number: null,
      ticket_ref: "T-2041",
      ...over,
    });
  const live = await fakeLive(page);
  const { store } = await open(page, [late()], "customer_service");

  for (const [locale, sentence, link] of [
    [LOCALES[1], "الشكوى T-2041: تم تجاوز مهلة الرد على العميل", /^عرض الشكوى/],
    [LOCALES[0], "Réclamation T-2041 : délai de réponse au client dépassé", /^Voir la réclamation/],
  ] as const) {
    await page.goto(`/${locale.code}/alertes`);
    await expect(rows(page)).toContainText(sentence);
    await expect(rows(page).locator("[dir=ltr]", { hasText: "T-2041" })).toHaveText("T-2041");
    await expect(rows(page).getByRole("link", { name: link })).toHaveAttribute(
      "href",
      `/${locale.code}/reclamations/T-2041`,
    );
    await checkPage(page, locale);
  }

  await live.ready();
  const next = late({ ticket_ref: "T-2042", created_at: "2026-12-18T14:20:00Z" });
  store.alerts.push(next);
  live.event("alert.created", created(next));
  const tray = page.getByRole("list", { name: /^Nouvelles alertes|^Alertes/ });
  await expect(tray).toContainText("Réclamation T-2042 : délai de réponse au client dépassé");
  await tray.getByRole("link", { name: /^Voir la réclamation : .*T-2042/ }).click();
  await expect(page).toHaveURL(/\/fr\/reclamations\/T-2042$/);
});

test("SEC1 R904 operations reads that codes for existing accounts wait, apart from the other SMS, in fr, en and ar", async ({
  page,
}) => {
  const held = (kind: StaffAlert["kind"], hour: number) =>
    anAlert({
      kind,
      rule: "R904",
      recipient_role: "operations",
      order_id: null,
      tracking_number: null,
      created_at: `2026-12-18T${hour}:00:00Z`,
    });
  await open(page, [held("accountCodesHeld", 13), held("smsHeld", 12)], "operations");
  for (const [code, sentence] of [
    ["fr", "Des codes SMS destinés à des comptes existants attendent"],
    ["en", "SMS codes for existing accounts are waiting"],
    ["ar", "رموز SMS موجهة إلى حسابات موجودة في الانتظار"],
  ] as const) {
    await page.goto(`/${code}/alertes`);
    await expect(rows(page)).toHaveCount(2);
    await expect(rows(page).filter({ hasText: sentence })).toHaveCount(1);
  }
});

test("RA7 a failed PATCH keeps the row and says so", async ({ page }) => {
  const { store } = await open(page, [anAlert()]);
  store.refuse = { status: 500, body: {} };
  await page.goto("/fr/alertes");
  const button = page.getByRole("button", { name: /^Marquer comme traitée/ });
  await button.click();
  await expect(rows(page).getByRole("alert")).toHaveText(
    "La modification n'a pas été enregistrée. Réessayez.",
  );
  await expect(rows(page)).toHaveCount(1);
  await expect(button).toBeFocused();
  await expect(bell(page)).toHaveAccessibleName("Alertes, 1 à traiter");
  store.refuse = null;
  await button.click();
  await expect(rows(page)).toHaveCount(0);
});

test("RA7 an alert that no longer exists leaves the list and the page says why", async ({
  page,
}) => {
  const alert = anAlert();
  const { store } = await open(page, [alert]);
  await page.goto("/fr/alertes");
  await expect(rows(page)).toHaveCount(1);
  store.alerts.length = 0;
  await page.getByRole("button", { name: /^Marquer comme traitée/ }).click();
  await expect(rows(page)).toHaveCount(0);
  await expect(page.getByText("Cette alerte n'existe plus.").first()).toBeVisible();
});

test("RA7 load more adds the next page, and a live event keeps both", async ({ page }) => {
  const live = await fakeLive(page);
  const list = [1, 2, 3].map((i) =>
    anAlert({ tracking_number: `FG-AAAA-000${i}`, created_at: `2026-12-18T1${i}:00:00Z` }),
  );
  const { store } = await open(page, list, "agent", 2);
  await page.goto("/fr/alertes");
  await group(page).click();
  await expect(rows(page)).toHaveCount(2);
  await live.ready();
  await page.getByRole("button", { name: "Afficher plus" }).click();
  await expect(rows(page)).toHaveCount(3);
  await expect(page.getByRole("button", { name: "Afficher plus" })).toHaveCount(0);

  store.alerts.find((a) => a.id === list[0]!.id)!.kind = "attemptsExhausted";
  live.event("alert.updated", { alert_id: list[0]!.id, state: "open", recipient_role: "agent" });
  await expect(rows(page).last()).toContainText("dernier essai de livraison échoué");
  await expect(rows(page)).toHaveCount(3);
});

test("RA7 each tab says when it is empty, and a failed read is an error, not an empty list", async ({
  page,
}) => {
  await open(page, []);
  await page.goto("/fr/alertes");
  await expect(page.getByText("Aucune alerte à traiter.")).toBeVisible();
  await page.getByRole("button", { name: "Traitées" }).click();
  await expect(page.getByText("Aucune alerte traitée.")).toBeVisible();
  await page.getByRole("button", { name: "Toutes" }).click();
  await expect(page.getByText("Aucune alerte.", { exact: true })).toBeVisible();
});

test("RA7 a failed count shows the bell with no number, and the list offers to try again", async ({
  page,
}) => {
  await fakeApi(page, {
    me: me("agent"),
    handlers: [(call) => (call.path === "/v1/alerts" ? { status: 500, body: {} } : undefined)],
  });
  await page.goto("/fr/alertes");
  await expect(page.getByText("Les alertes n'ont pas pu être chargées.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Réessayer" })).toBeVisible();
  await expect(bell(page)).toHaveAccessibleName("Alertes");
  await expect(page.locator("[data-bell-count]")).toHaveCount(0);
});

test("RA7 the pill stops at 99+ while the name says the number", async ({ page }) => {
  await open(
    page,
    Array.from({ length: 120 }, () => anAlert()),
  );
  await page.goto("/fr/alertes");
  await expect(page.locator("[data-bell-count]")).toHaveText("99+");
  await expect(bell(page)).toHaveAccessibleName("Alertes, 120 à traiter");
  await checkPage(page, LOCALES[0]);
});

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`RA7 /alertes in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const { api } = await open(page, [
        anAlert({ kind: "proofMissing", rule: "R407", driver: DRIVER }),
        anAlert({
          state: "handled",
          handled_at: "2026-12-18T14:00:00Z",
          handled_by: COLLEAGUE,
          created_at: "2026-12-17T09:00:00Z",
        }),
      ]);
      await page.goto(`/${locale.code}/alertes?etat=toutes`);
      await expect(rows(page)).toHaveCount(2);
      await expect(page.locator("[data-bell-count]")).toHaveText("1");
      await checkPage(page, locale);
      expect(api.unexpected).toEqual([]);
    });
  }
}

test("BO-01 an alert says its time and driver, never the rule number it comes with", async ({
  page,
}) => {
  const alerts = [
    anAlert({ kind: "proofMissing", rule: "R407", driver: DRIVER }),
    anAlert({ kind: "cashGap", rule: "R703", driver: DRIVER, order_id: null }),
    anAlert(),
  ];
  await open(page, alerts);
  await page.goto("/fr/alertes");
  await expect(rows(page)).toHaveCount(3);
  await expect(page.locator("body")).not.toContainText(/\bR[1-9]\d{2}\b/, { useInnerText: true });
});

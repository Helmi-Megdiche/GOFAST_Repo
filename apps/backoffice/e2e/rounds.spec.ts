import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import { messages } from "@fastgo/i18n";
import { pressBack } from "./back";
import { LOCALES, VIEWPORTS, checkPage, fakeApi, me, type Call } from "./helpers";
import {
  DAY,
  DRIVERS,
  DRV_HEDI,
  DRV_SAMI,
  LAC,
  MARSA,
  QUEUE,
  R_LAC,
  R_MARSA,
  ZONES,
  refusal,
  stop,
  summary,
  ITEM_FREE,
  driver,
} from "./rounds-fixtures";

// BO-15 A07 DR07 DR08: the rounds of a day, their stops, the editor and the give dialog, against a faked /v1 typed on the contract.

const fr = messages.fr.backoffice.rounds;
type Rounds = Record<string, typeof MARSA>;
type Over = {
  role?: string;
  rounds?: Rounds;
  drivers?: unknown;
  write?: (call: Call) => { status: number; body?: unknown } | undefined;
};

const setup = async (page: Page, over: Over = {}) => {
  // "Today" is the day of the fixtures (RV-08): a round of a later day has no "give" button.
  await page.clock.setFixedTime(`${DAY}T10:00:00Z`);
  const rounds: Rounds = over.rounds ?? { [R_LAC]: LAC, [R_MARSA]: MARSA };
  return fakeApi(page, {
    me: me(over.role ?? "logistics"),
    queue: { status: 200, body: QUEUE },
    zones: { status: 200, body: ZONES },
    handlers: [
      (call) => {
        if (call.method !== "GET") return over.write?.(call);
        if (call.path === "/v1/rounds")
          return {
            status: 200,
            body: { day: DAY, items: Object.values(rounds).map(summary) },
          };
        const drivers = /^\/v1\/rounds\/[^/]+\/drivers$/.test(call.path);
        if (drivers) return { status: 200, body: over.drivers ?? DRIVERS };
        const one = /^\/v1\/rounds\/([^/]+)$/.exec(call.path);
        if (one && rounds[one[1]!]) return { status: 200, body: rounds[one[1]!] };
        return undefined;
      },
    ],
  });
};
const open = async (page: Page, query = `jour=${DAY}`, locale = "fr") => {
  await page.goto(`/${locale}/tournees?${query}`);
  await expect(page.locator("main h1")).toBeVisible();
};
const writes = (api: Awaited<ReturnType<typeof fakeApi>>) =>
  api.calls.filter((c) => c.method !== "GET" && c.path.startsWith("/v1/rounds"));
const panel = (page: Page) => page.getByRole("region", { name: /Arrêts de la tournée/ });
const notice = (page: Page) => page.locator('main [aria-live="polite"]').first();
const stopNames = (page: Page) => page.locator("ol li span.text-muted");

/** A faked /v1/live: `changed` says a mission moved, so the screen reads the round again. */
async function fakeLive(page: Page) {
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket("**/v1/live", (ws) => {
    sockets.push(ws);
  });
  const send = (frame: unknown) => sockets[sockets.length - 1]!.send(JSON.stringify(frame));
  const at = `${DAY}T10:00:00Z`;
  return {
    ready: async () => {
      await expect.poll(() => sockets.length).toBeGreaterThan(0);
      send({ type: "ready", at, heartbeat_seconds: 25 });
    },
    changed: () =>
      send({
        type: "event",
        id: "00000000-0000-4000-a000-000000000001",
        name: "mission.status",
        at,
        data: {},
      }),
  };
}
/** MARSA after a colleague added a stop. */
const MARSA_CHANGED = { ...MARSA, revision: 2, stops: [...MARSA.stops, stop(8)] };
const readsOf = (api: Awaited<ReturnType<typeof fakeApi>>, id: string) =>
  api.calls.filter((c) => c.method === "GET" && c.path === `/v1/rounds/${id}`).length;

for (const locale of ["fr", "ar", "en"] as const) {
  for (const viewport of VIEWPORTS) {
    test(`BO-15 A07 list, stops, editor and give in ${locale} at ${viewport.width}px: no horizontal scroll, axe`, async ({
      page,
    }) => {
      const l = LOCALES.find((x) => x.code === locale)!;
      const t = messages[locale].backoffice.rounds;
      await page.setViewportSize(viewport);
      const api = await setup(page);
      await open(page, `jour=${DAY}&tournee=${R_MARSA}`, locale);
      await expect(page.getByText("Maison Rim")).toBeVisible();
      await checkPage(page, l);
      await page.getByRole("button", { name: t.detail.give }).click();
      await expect(page.getByRole("dialog").getByRole("radio")).toHaveCount(1);
      await checkPage(page, l);
      await page.getByRole("button", { name: t.give.cancel }).click();
      await page.getByRole("button", { name: t.detail.reorder }).click();
      await expect(page.getByText(t.editor.waiting)).toBeVisible();
      await expect(page.getByText("FG-3WNA-9TZD")).toBeVisible();
      await checkPage(page, l);
      expect(api.unexpected).toEqual([]);
    });
  }
}

test("BO-15 A07 DR07 lists the rounds of the day with their progress and stops", async ({
  page,
}) => {
  const api = await setup(page);
  await open(page);
  await expect(page.getByText("Non affectée, 3 arrêts")).toBeVisible();
  await expect(page.getByText("Sami T., Moto, 4 arrêts")).toBeVisible();
  const bar = page.getByRole("progressbar", { name: "Avancement de la tournée Lac" });
  await expect(bar).toHaveAttribute("aria-valuenow", "1");
  await expect(page.getByText("1 arrêt fait sur 4")).toBeVisible();
  await page.getByRole("button", { name: /^Lac, 14/ }).click();
  await expect(page).toHaveURL(new RegExp(`tournee=${R_LAC}`));
  await expect(page.getByRole("heading", { name: "Arrêts de la tournée Lac" })).toBeFocused();
  await expect(panel(page).locator('[aria-current="step"]')).toContainText("Salma T.");
  await expect(panel(page).getByText(fr.detail.current)).toBeVisible();
  await expect(panel(page).getByText(/Échec à 13/)).toBeVisible();
  await expect(
    panel(page).getByRole("link", { name: LAC.stops[2]!.tracking_number }),
  ).toHaveAttribute("href", `/fr/commandes/${LAC.stops[2]!.order_id}`);
  // Something was given: no delete.
  await expect(page.getByRole("button", { name: fr.detail.remove })).toHaveCount(0);
  await page.getByRole("button", { name: fr.day.next }).click();
  await expect
    .poll(() => api.calls.some((c) => c.path === "/v1/rounds" && c.search === "?day=2026-12-25"))
    .toBe(true);
});

test("BO-15 A07 DR08 creates a round from the waiting orders", async ({ page }) => {
  const api = await setup(page, { write: () => ({ status: 201, body: MARSA }) });
  await open(page);
  await page.getByRole("button", { name: fr.create }).click();
  await page.getByRole("button", { name: fr.editor.create }).click();
  await expect(page.getByText(fr.editor.nameRequired)).toBeVisible();
  await page.getByRole("textbox", { name: fr.editor.name }).fill("Bardo matin");
  await page.getByLabel(fr.editor.date).fill("2027-01-05");
  await page.getByLabel(fr.editor.time).fill("14:00");
  // The order of another round is not offered.
  await expect(page.getByRole("button", { name: "Ajouter la commande FG-7K4M-2QXP" })).toHaveCount(
    0,
  );
  await page.getByRole("button", { name: "Ajouter la commande FG-3WNA-9TZD" }).click();
  await page.getByRole("button", { name: fr.editor.create }).click();
  await expect(notice(page)).toContainText(fr.result.created);
  const [post] = writes(api);
  expect(post!.body).toEqual({
    name: "Bardo matin",
    start_at: "2027-01-05T13:00:00.000Z",
    stops: [{ order_id: QUEUE.items[1]!.order_id, leg: "pickup" }],
  });
  expect(post!.headers["idempotency-key"]).toBeTruthy();
});

test("BO-15 A07 a lost answer sends the same create again with the same key", async ({ page }) => {
  let n = 0;
  const api = await setup(page, {
    write: () => (n++ === 0 ? { status: 500, body: {} } : { status: 201, body: MARSA }),
  });
  await open(page);
  await page.getByRole("button", { name: fr.create }).click();
  await page.getByRole("textbox", { name: fr.editor.name }).fill("Bardo");
  await page.getByLabel(fr.editor.time).fill("09:00");
  await page.getByRole("button", { name: "Ajouter la commande FG-3WNA-9TZD" }).click();
  await page.getByRole("button", { name: fr.editor.create }).click();
  await page.getByRole("button", { name: fr.editor.resend }).click();
  await expect(notice(page)).toContainText(fr.result.created);
  const [first, second] = writes(api);
  expect(second!.body).toEqual(first!.body);
  expect(second!.headers["idempotency-key"]).toBe(first!.headers["idempotency-key"]);
});

test("BO-15 A07 reorders with the keyboard: the focus follows the stop and it is announced", async ({
  page,
}) => {
  const api = await setup(page, { write: () => ({ status: 200, body: MARSA }) });
  await open(page, `jour=${DAY}&tournee=${R_MARSA}`);
  await page.getByRole("button", { name: fr.detail.reorder }).click();
  const second = MARSA.stops[1]!.tracking_number;
  const up = page.getByRole("button", { name: `Monter l'arrêt ${second}` });
  await up.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText("Arrêt déplacé, position 1 sur 3")).toBeAttached();
  await expect(up).toBeFocused();
  await expect(up).toHaveAttribute("aria-disabled", "true");
  const down = page.getByRole("button", { name: `Descendre l'arrêt ${second}` });
  await down.focus();
  await page.keyboard.press("Enter");
  await expect(down).toBeFocused();
  await page.keyboard.press("Enter");
  const box = await up.boundingBox();
  expect(Math.min(box!.width, box!.height)).toBeGreaterThanOrEqual(44);
  await page.getByRole("button", { name: fr.editor.save }).click();
  await expect(notice(page)).toContainText(fr.result.saved);
  const [put] = writes(api);
  expect(put!.method).toBe("PUT");
  expect(put!.body).toMatchObject({ revision: 1, name: "La Marsa" });
  expect((put!.body as { stops: { order_id: string }[] }).stops.map((s) => s.order_id)).toEqual(
    [0, 2, 1].map((i) => MARSA.stops[i]!.order_id),
  );
});

test("BO-15 A07 suggests an order, warns before losing changes, keeps started stops", async ({
  page,
}) => {
  await setup(page);
  await open(page, `jour=${DAY}&tournee=${R_MARSA}`);
  await page.getByRole("button", { name: fr.detail.reorder }).click();
  await page.getByRole("button", { name: fr.editor.suggest }).click();
  // Earliest window first, no window last.
  await expect(stopNames(page).first()).toContainText(MARSA.stops[2]!.tracking_number);
  await page.getByRole("button", { name: fr.editor.cancel }).click();
  await expect(page.getByRole("dialog")).toContainText(fr.leave.title);
  await page.getByRole("button", { name: fr.leave.confirm }).click();
  await page.getByRole("button", { name: /^Lac, 14/ }).click();
  await page.getByRole("button", { name: fr.detail.reorder }).click();
  await expect(
    page.getByRole("button", { name: `Retirer l'arrêt ${LAC.stops[0]!.tracking_number}` }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: `Retirer l'arrêt ${LAC.stops[3]!.tracking_number}` }),
  ).toBeVisible();
});

test("BO-15 A07 a round changed by someone else is read again and nothing is kept", async ({
  page,
}) => {
  const api = await setup(page, { write: () => refusal(409, "round", "roundChanged") });
  await open(page, `jour=${DAY}&tournee=${R_MARSA}`);
  await page.getByRole("button", { name: fr.detail.reorder }).click();
  await page.getByRole("textbox", { name: fr.editor.name }).fill("Autre");
  const reads = () => api.calls.filter((c) => c.path === `/v1/rounds/${R_MARSA}`).length;
  const before = reads();
  await page.getByRole("button", { name: fr.editor.save }).click();
  await expect(notice(page)).toContainText(fr.refusals.roundChanged);
  await expect.poll(reads).toBeGreaterThan(before);
});

test("BO-15 A07 a refused save names the stop", async ({ page }) => {
  await setup(page, { write: () => refusal(409, "stops.1", "inAnotherRound") });
  await open(page, `jour=${DAY}&tournee=${R_MARSA}`);
  await page.getByRole("button", { name: fr.detail.reorder }).click();
  await page.getByRole("button", { name: fr.editor.save }).click();
  await expect(page.locator("main").getByRole("alert")).toContainText(
    `Arrêt 2, ${MARSA.stops[1]!.tracking_number} : ${fr.refusals.inAnotherRound}`,
  );
});

test("BO-15 A07 DR08 BO-07 gives the round to a driver: who can, the body and the key", async ({
  page,
}) => {
  let n = 0;
  const rounds: Rounds = { [R_LAC]: LAC, [R_MARSA]: MARSA };
  const api = await setup(page, {
    rounds,
    write: () => {
      if (n++ === 0) return { status: 500, body: {} };
      // The give took every waiting stop: the round read after it says so.
      rounds[R_MARSA] = {
        ...MARSA,
        stops: MARSA.stops.map((s) => ({ ...s, state: "accepted" as const })),
      };
      return { status: 200, body: MARSA };
    },
  });
  await open(page, `jour=${DAY}&tournee=${R_MARSA}`);
  await page.getByRole("button", { name: fr.detail.give }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText(fr.give.text);
  await expect(dialog.getByRole("radio")).toHaveCount(1);
  await expect(dialog).toContainText("Zone non couverte : 3 arrêts");
  await expect(dialog.getByRole("link", { name: "Appeler Sami T." })).toHaveAttribute(
    "href",
    "tel:+21620111222",
  );
  await expect(dialog.getByRole("button", { name: fr.give.choose })).toBeDisabled();
  await dialog.getByRole("radio").check();
  await dialog.getByRole("button", { name: /^Donner à/ }).click();
  await expect(dialog).toContainText(fr.refusals.unavailable);
  await dialog.getByRole("button", { name: fr.give.resend }).click();
  await expect(notice(page)).toContainText("Tournée donnée à");
  const [first, second] = writes(api);
  expect(first!.path).toBe(`/v1/rounds/${R_MARSA}/driver`);
  expect(first!.body).toEqual({ driver_id: DRV_SAMI, revision: 1 });
  expect(second!.body).toEqual(first!.body);
  expect(first!.headers["idempotency-key"]).toBeTruthy();
  expect(second!.headers["idempotency-key"]).toBe(first!.headers["idempotency-key"]);
});

test("BO-15 A07 RV-39 a lost give is sent again as it was, after a live change and a closed dialog", async ({
  page,
}) => {
  let n = 0;
  const rounds: Rounds = { [R_MARSA]: MARSA };
  const live = await fakeLive(page);
  const api = await setup(page, {
    rounds,
    write: () => (n++ < 2 ? { status: 500, body: {} } : refusal(409, "round", "roundChanged")),
  });
  await open(page, `jour=${DAY}&tournee=${R_MARSA}`);
  await live.ready();
  await page.getByRole("button", { name: fr.detail.give }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("radio").check();
  await dialog.getByRole("button", { name: /^Donner à/ }).click();
  await expect(dialog).toContainText(fr.refusals.unavailable);
  rounds[R_MARSA] = MARSA_CHANGED;
  const before = readsOf(api, R_MARSA);
  live.changed();
  await expect.poll(() => readsOf(api, R_MARSA)).toBeGreaterThan(before);
  await expect(page.getByText("Client 8")).toBeVisible();
  await expect(dialog.getByRole("radio")).toBeDisabled();
  await dialog.getByRole("button", { name: fr.give.resend }).click();
  await expect.poll(() => writes(api).length).toBe(2);
  await dialog.getByRole("button", { name: fr.give.cancel }).click();
  await page.getByRole("button", { name: fr.detail.give }).click();
  await expect(dialog).toContainText(fr.refusals.unavailable);
  await expect(dialog.getByRole("radio")).toBeChecked();
  await expect(dialog.getByRole("radio")).toBeDisabled();
  await dialog.getByRole("button", { name: fr.give.resend }).click();
  await expect(notice(page)).toContainText(fr.refusals.roundChanged);
  const sent = writes(api);
  expect(sent).toHaveLength(3);
  for (const again of sent.slice(1)) {
    expect(again.body).toEqual({ driver_id: DRV_SAMI, revision: 1 });
    expect(again.headers["idempotency-key"]).toBe(sent[0]!.headers["idempotency-key"]);
  }
});

test("BO-15 A07 a round changed while the dialog is open is given with the revision that was shown", async ({
  page,
}) => {
  const rounds: Rounds = { [R_MARSA]: MARSA };
  const live = await fakeLive(page);
  const api = await setup(page, { rounds, write: () => refusal(409, "round", "roundChanged") });
  await open(page, `jour=${DAY}&tournee=${R_MARSA}`);
  await live.ready();
  await page.getByRole("button", { name: fr.detail.give }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("radio").check();
  rounds[R_MARSA] = MARSA_CHANGED;
  const before = readsOf(api, R_MARSA);
  live.changed();
  await expect.poll(() => readsOf(api, R_MARSA)).toBeGreaterThan(before);
  await expect(page.getByText("Client 8")).toBeVisible();
  await dialog.getByRole("button", { name: /^Donner à/ }).click();
  await expect(notice(page)).toContainText(fr.refusals.roundChanged);
  expect(writes(api).map((c) => c.body)).toEqual([{ driver_id: DRV_SAMI, revision: 1 }]);
});

test("BO-15 A07 a round of a later day has no give button and says when it can be given", async ({
  page,
}) => {
  await setup(page, { rounds: { [R_MARSA]: { ...MARSA, start_at: "2026-12-26T09:00:00Z" } } });
  await open(page, `jour=2026-12-26&tournee=${R_MARSA}`);
  await expect(page.getByText(/à partir du 26/)).toBeVisible();
  await expect(page.getByRole("button", { name: fr.detail.reorder })).toBeVisible();
  await expect(page.getByRole("button", { name: fr.detail.give })).toHaveCount(0);
});

test("BO-15 A07 a save refused because a stop started reads the round again", async ({ page }) => {
  const api = await setup(page, { write: () => refusal(409, "stops", "stopStarted") });
  await open(page, `jour=${DAY}&tournee=${R_MARSA}`);
  await page.getByRole("button", { name: fr.detail.reorder }).click();
  const before = readsOf(api, R_MARSA);
  await page.getByRole("button", { name: fr.editor.save }).click();
  await expect(notice(page)).toContainText(fr.refusals.stopStarted);
  await expect.poll(() => readsOf(api, R_MARSA)).toBeGreaterThan(before);
});

test("BO-15 A07 a waiting order says who holds its parcels", async ({ page }) => {
  await setup(page);
  const held = { ...ITEM_FREE, held_by: { driver_id: DRV_SAMI, name: "Sami T." } };
  await page.route("**/v1/dispatch/queue*", (route) =>
    route.fulfill({ json: { ...QUEUE, items: [held] } }),
  );
  await open(page, `jour=${DAY}&tournee=${R_MARSA}`);
  await page.getByRole("button", { name: fr.detail.reorder }).click();
  const heldBy = messages.fr.backoffice.dispatch.queue.heldBy.replace("{name}", "⁨Sami T.⁩");
  await expect(page.getByText(heldBy)).toBeVisible();
});

test("BO-15 A07 the dispatch queue shows the date of a round of another day", async ({ page }) => {
  await setup(page);
  await page.clock.setFixedTime("2026-12-23T10:00:00Z");
  await page.goto("/fr/dispatch");
  await expect(page.getByRole("link", { name: /Dans la tournée La Marsa, 24.*16/ })).toBeVisible();
});

test("BO-15 A07 the current driver of the round is preselected", async ({ page }) => {
  await setup(page);
  await open(page, `jour=${DAY}&tournee=${R_LAC}`);
  await page.getByRole("button", { name: fr.detail.give }).click();
  await expect(page.getByRole("dialog").getByRole("radio")).toBeChecked();
});

for (const [reason, name, status] of [
  ["cashCeiling", "stops.1", 422],
  ["offDuty", "stops.0", 422],
  ["notAvailable", "stops.0", 422],
  ["zoneNotCovered", "stops.2", 422],
  ["noVehicle", "stops.0", 422],
  ["insuranceExpired", "stops.0", 422],
  ["inspectionExpired", "stops.0", 422],
  ["cashNotRemitted", "stops.0", 422],
  ["notADriver", "driver_id", 422],
  ["roundOver", "round", 409],
  ["tooEarly", "round", 409],
  ["nothingToGive", "round", 409],
  ["otherDriver", "round", 409],
] as const) {
  test(`BO-15 A07 R302 R304 a refused give shows ${reason}`, async ({ page }) => {
    await setup(page, { write: () => refusal(status, name, reason) });
    await open(page, `jour=${DAY}&tournee=${R_MARSA}`);
    await page.getByRole("button", { name: fr.detail.give }).click();
    await page.getByRole("dialog").getByRole("radio").check();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: /^Donner à/ })
      .click();
    const index = /^stops\.(\d)$/.exec(name)?.[1];
    const where = status === 409 ? notice(page) : page.getByRole("dialog");
    await expect(where).toContainText(fr.refusals[reason]);
    if (index)
      await expect(where).toContainText(
        `Arrêt ${Number(index) + 1}, ${MARSA.stops[Number(index)]!.tracking_number}`,
      );
    if (reason === "cashCeiling") await expect(where).toContainText(fr.approveAlone);
  });
}

test("BO-15 A07 DR07 DR08 an agent reads and changes nothing", async ({ page }) => {
  const api = await setup(page, { role: "agent" });
  await open(page, `jour=${DAY}&tournee=${R_MARSA}`);
  await expect(page.getByText("Maison Rim")).toBeVisible();
  await expect(page.getByText(fr.agentNote)).toBeVisible();
  for (const name of [fr.create, fr.detail.give, fr.detail.reorder, fr.detail.remove])
    await expect(page.getByRole("button", { name })).toHaveCount(0);
  expect(writes(api)).toEqual([]);
});

test("BO-15 A07 DR07 an accountant gets no access and nothing is requested", async ({ page }) => {
  const api = await setup(page, { role: "accountant" });
  await page.goto("/fr/tournees");
  await expect(page.locator("main h1")).toHaveText("Accès refusé");
  expect(api.calls.filter((c) => c.path.startsWith("/v1/rounds"))).toEqual([]);
});

test("BO-15 A07 a round of a past day is read-only", async ({ page }) => {
  await setup(page, { rounds: { [R_MARSA]: { ...MARSA, editable: false } } });
  await open(page, `jour=${DAY}&tournee=${R_MARSA}`);
  await expect(page.getByText(fr.detail.readOnly)).toBeVisible();
  for (const name of [fr.detail.give, fr.detail.reorder, fr.detail.remove])
    await expect(page.getByRole("button", { name })).toHaveCount(0);
});

test("BO-15 A07 DR08 deletes a round nothing was given from, after a confirm step", async ({
  page,
}) => {
  const api = await setup(page, { write: () => ({ status: 204 }) });
  await open(page, `jour=${DAY}&tournee=${R_MARSA}`);
  await page.getByRole("button", { name: fr.detail.remove }).click();
  expect(writes(api)).toEqual([]);
  await expect(page.getByRole("button", { name: fr.remove.confirm, exact: true })).toHaveClass(
    /border-danger/,
  );
  await page.getByRole("button", { name: fr.remove.confirm, exact: true }).click();
  await expect(notice(page)).toContainText(fr.result.removed);
  expect(writes(api).map((c) => `${c.method} ${c.path}`)).toEqual([`DELETE /v1/rounds/${R_MARSA}`]);
});

test("BO-15 A07 the dispatch queue names the round of an order", async ({ page }) => {
  await setup(page);
  await page.goto("/fr/dispatch");
  const link = page.getByRole("link", { name: /Dans la tournée La Marsa, 16/ });
  await expect(link).toHaveAttribute("href", new RegExp(`^/fr/tournees\\?.*tournee=${R_MARSA}`));
});

test("BO-15 A07 adds the rides of the round's driver and the next page of the queue", async ({
  page,
}) => {
  const ride = {
    mission_id: "9a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b4001",
    order_id: "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b9050",
    tracking_number: "FG-4RDE-2XYZ",
    service: "express",
    kind: "delivery",
    status: "accepted",
    driver_id: DRV_SAMI,
    driver_name: "Sami T.",
    pickup: LAC.stops[0]!.place,
    delivery: { ...LAC.stops[0]!.place, zone_name: "Marina" },
  };
  const gone = { ...LAC.stops[3]!, state: "gone" as const };
  await setup(page, {
    rounds: { [R_LAC]: { ...LAC, stops: [...LAC.stops.slice(0, 3), gone] } },
  });
  await page.route("**/v1/dispatch/map", (route) =>
    route.fulfill({
      json: { at: `${DAY}T10:00:00Z`, lost_after_seconds: 300, drivers: [], rides: [ride] },
    }),
  );
  await page.route("**/v1/dispatch/queue*", (route) =>
    route.fulfill({
      json: new URL(route.request().url()).searchParams.has("cursor")
        ? { ...QUEUE, items: [{ ...QUEUE.items[1]!, tracking_number: "FG-6PGE-3TWO" }] }
        : { ...QUEUE, items: [], next_cursor: "p2" },
    }),
  );
  await open(page, `jour=${DAY}&tournee=${R_LAC}`);
  await expect(panel(page).getByText(fr.detail.gone)).toBeVisible();
  await page.getByRole("button", { name: fr.detail.reorder }).click();
  await page.getByRole("button", { name: "Ajouter la commande FG-4RDE-2XYZ" }).click();
  await expect(page.getByText("Arrêt ajouté, position 5 sur 5")).toBeAttached();
  await page.getByRole("button", { name: fr.editor.more }).click();
  await expect(
    page.getByRole("button", { name: "Ajouter la commande FG-6PGE-3TWO" }),
  ).toBeVisible();
});

const leaveBadge = messages.fr.backoffice.dispatch.reasons.onLeave;

test("BO-15 GES-06 A07 a driver on leave is flagged in the give dialog, warned and still given", async ({
  page,
}) => {
  const drivers = {
    items: [
      driver({ on_leave: true }),
      driver({
        driver_id: DRV_HEDI,
        name: "Hedi M.",
        eligible: false,
        on_leave: true,
        refusals: [{ reason: "zoneNotCovered", stop_count: 3 }],
      }),
    ],
  };
  const api = await setup(page, { drivers, write: () => ({ status: 200, body: MARSA }) });
  await open(page, `jour=${DAY}&tournee=${R_MARSA}`);
  await page.getByRole("button", { name: fr.detail.give }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText(leaveBadge)).toHaveCount(2);
  // The badge is part of the name of the radio.
  await expect(dialog.getByRole("radio", { name: new RegExp(leaveBadge) })).toBeVisible();
  await expect(dialog).not.toContainText(fr.give.onLeave);
  await dialog.getByRole("radio").check();
  await expect(dialog).toContainText(fr.give.onLeave);
  await checkPage(page, LOCALES[0]!);
  await dialog.getByRole("button", { name: /^Donner à/ }).click();
  await expect(notice(page)).toContainText("Tournée donnée à");
  expect(writes(api)).toHaveLength(1);
});

// #537: the first answer was lost, a stop was added, and the replayed success does not cover it.
const MARSA_ADDED = {
  ...MARSA,
  revision: 2,
  stops: [...MARSA.stops.map((s) => ({ ...s, state: "accepted" as const })), stop(8)],
};
const lostThenDone = () => {
  let n = 0;
  return () => (n++ === 0 ? { status: 500, body: {} } : { status: 200, body: MARSA });
};
const giveTwice = async (page: Page, before: () => void) => {
  await page.getByRole("button", { name: fr.detail.give }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("radio").check();
  await dialog.getByRole("button", { name: /^Donner à/ }).click();
  await expect(dialog).toContainText(fr.refusals.unavailable);
  before();
  await dialog.getByRole("button", { name: fr.give.resend }).click();
};

test("BO-15 A07 #537 a re-sent give that leaves a stop waiting says so", async ({ page }) => {
  const rounds: Rounds = { [R_MARSA]: MARSA };
  await setup(page, { rounds, write: lostThenDone() });
  await open(page, `jour=${DAY}&tournee=${R_MARSA}`);
  await giveTwice(page, () => (rounds[R_MARSA] = MARSA_ADDED));
  await expect(notice(page)).toContainText(
    /Tournée confiée à .*Sami T\..*, mais 1 arrêt attend encore : confiez-la de nouveau\./,
  );
});

test("BO-15 A07 #537 when the read after a re-sent give fails, the screen counts nothing and asks to check", async ({
  page,
}) => {
  const rounds: Rounds = { [R_MARSA]: MARSA };
  await setup(page, { rounds, write: lostThenDone() });
  await open(page, `jour=${DAY}&tournee=${R_MARSA}`);
  await giveTwice(page, () => delete rounds[R_MARSA]);
  await expect(notice(page)).toContainText("ses arrêts n'ont pas pu être relus");
  await expect(notice(page)).not.toContainText("attendent encore");
});

test("BO-15 A07 #537 a first-try give reads the round no more than before", async ({ page }) => {
  const api = await setup(page, { write: () => ({ status: 200, body: MARSA }) });
  await open(page, `jour=${DAY}&tournee=${R_MARSA}`);
  await page.getByRole("button", { name: fr.detail.give }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("radio").check();
  const before = readsOf(api, R_MARSA);
  await dialog.getByRole("button", { name: /^Donner à/ }).click();
  await expect(notice(page)).toContainText("Tournée donnée à");
  await expect(page.getByRole("button", { name: fr.detail.give })).toBeVisible();
  // The one read is the screen reading itself again.
  expect(readsOf(api, R_MARSA)).toBe(before + 1);
});

// #537: the browser's Back button. The queue of the dispatch screen links to the round, so Back leads to another page.
const editFromDispatch = async (page: Page) => {
  await setup(page);
  await page.goto("/fr/dispatch");
  await page.getByRole("link", { name: /La Marsa/ }).click();
  await page.getByRole("button", { name: fr.detail.reorder }).click();
  await expect(page.getByRole("textbox", { name: fr.editor.name })).toBeVisible();
};
const back = (page: Page) => page.evaluate(() => history.back());

test("BO-15 A07 #537 Back with a change asks: stay keeps the draft, leave goes back", async ({
  page,
}) => {
  await editFromDispatch(page);
  const name = page.getByRole("textbox", { name: fr.editor.name });
  await name.fill("Autre");
  const address = page.url();
  await back(page);
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText(fr.leave.title);
  await dialog.getByRole("button", { name: fr.leave.keep }).click();
  await expect(name).toHaveValue("Autre");
  expect(page.url()).toBe(address);
  await back(page);
  await dialog.getByRole("button", { name: fr.leave.confirm }).click();
  await expect(page).toHaveURL(/\/fr\/dispatch$/);
  await expect(page.locator("main h1")).toHaveText("Dispatch");
  await expect(dialog).toHaveCount(0);
});

// The browser sends a dialog's `close` event a moment after it closed. Here it is held until the test lets it go.
test("BO-15 A07 #537 Back right after stay asks again, before the closed dialog reports", async ({
  page,
}) => {
  await editFromDispatch(page);
  const name = page.getByRole("textbox", { name: fr.editor.name });
  await name.fill("Autre");
  await back(page);
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText(fr.leave.title);
  await page.evaluate(() => {
    const hold = (event: Event) => {
      event.stopImmediatePropagation();
      window.addEventListener(
        "test:release",
        () => {
          window.removeEventListener("close", hold, true);
          event.target?.dispatchEvent(new Event("close"));
          document.body.dataset.released = "yes";
        },
        { once: true },
      );
    };
    window.addEventListener("close", hold, true);
  });
  await dialog.getByRole("button", { name: fr.leave.keep }).click();
  await expect(dialog).toHaveCount(0);
  await back(page);
  await expect(dialog).toContainText(fr.leave.title);
  await page.evaluate(() => window.dispatchEvent(new Event("test:release")));
  await expect(page.locator("body")).toHaveAttribute("data-released", "yes");
  await expect(dialog).toContainText(fr.leave.title);
  await dialog.getByRole("button", { name: fr.leave.confirm }).click();
  await expect(page).toHaveURL(/\/fr\/dispatch$/);
});

test("BO-15 A07 #668 the Back button pressed twice keeps the draft and asks", async ({ page }) => {
  await editFromDispatch(page);
  const name = page.getByRole("textbox", { name: fr.editor.name });
  await name.fill("Autre");
  const address = page.url();
  await pressBack(page, 2);
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText(fr.leave.title);
  await dialog.getByRole("button", { name: fr.leave.keep }).click();
  await expect(name).toHaveValue("Autre");
  expect(page.url()).toBe(address);
});

test("BO-15 A07 #537 Back without a change does not ask", async ({ page }) => {
  await editFromDispatch(page);
  await back(page);
  await expect(page).toHaveURL(/\/fr\/dispatch$/);
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

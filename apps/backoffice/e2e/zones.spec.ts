import { mkdirSync } from "node:fs";
import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import { messages } from "@fastgo/i18n";
import { pressBack } from "./back";
import { LOCALES, VIEWPORTS, apiError, checkPage, fakeApi, me, type Call } from "./helpers";
import {
  CENTRE,
  LAC,
  MARSA,
  ZONE_MAP,
  Z_CENTRE,
  Z_LAC,
  Z_MARSA,
  Z_NEW,
  zone,
} from "./zones-fixtures";

// ADM6 BO-13 R201 DR18 (A17): the zones screen, against a faked /v1 typed on the contract.

const fr = messages.fr.backoffice.zones;
const UNSURE = messages.fr.backoffice.hr.failures.unsure;
type Reply = { status: number; body?: unknown } | "abort";

async function setup(
  page: Page,
  {
    role = "logistics",
    write,
  }: { role?: string; write?: (call: Call, n: number) => Reply | undefined } = {},
) {
  const writes: Call[] = [];
  const state = { items: [...ZONE_MAP.items] };
  const api = await fakeApi(page, {
    me: me(role),
    handlers: [
      (call) => {
        if (call.method === "GET" && call.path === "/v1/zones/map")
          return { status: 200, body: { items: state.items } };
        if (call.method === "POST" && call.path === "/v1/zones") writes.push(call);
        else if (call.method === "PATCH" && call.path.startsWith("/v1/zones/")) writes.push(call);
        else return undefined;
        return write?.(call, writes.length - 1);
      },
    ],
  });
  return { api, writes, state };
}

const saved = (z: ReturnType<typeof zone>, overlaps: (typeof CENTRE)[] = [], status = 200) => ({
  status,
  body: {
    zone: z,
    overlaps: overlaps.map(({ id, name, name_ar, name_en }) => ({ id, name, name_ar, name_en })),
  },
});
const map = (page: Page) => page.getByTestId("zones-map");
const card = (page: Page, id: string) => page.locator(`[data-zone-card="${id}"]`);
const corners = (page: Page) => page.locator("[data-corner]");
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const tap = (page: Page, x: number, y: number) => map(page).click({ position: { x, y } });
const fill = async (page: Page, name = "Ariana Nord") => {
  await page.getByLabel(fr.panel.nameFr).fill(name);
  await page.getByLabel(fr.panel.nameAr).fill("أريانة الشمالية");
  await page.getByLabel(fr.panel.nameEn).fill("North Ariana");
};
const addByKeyboard = async (page: Page, lat: string, lng: string) => {
  await page.getByLabel(fr.drawing.newLat).focus();
  await page.keyboard.type(lat);
  await page.keyboard.press("Tab");
  await page.keyboard.type(lng);
  await page.keyboard.press("Enter");
};
const save = (page: Page) => button(page, fr.form.save);

const SHOTS = "test-results/shots";
const shot = async (page: Page, name: string) => {
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/zones-${name}.png`, fullPage: true });
};

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`BO-13 DR18 zones in ${locale.code} at ${viewport.width}px: list, map, panel, drawing, axe, no horizontal scroll`, async ({
      page,
    }) => {
      const m = messages[locale.code].backoffice.zones;
      await page.setViewportSize(viewport);
      const { api } = await setup(page);
      await page.goto(`/${locale.code}/zones`);
      await expect(page.locator("[data-zone-card]")).toHaveCount(3);
      await expect(map(page).locator("path[data-zone-shape]")).toHaveCount(3);
      await expect(map(page).locator("..")).toHaveAttribute("dir", "ltr");
      await expect(page.getByRole("link", { name: "© OpenStreetMap contributors" })).toBeVisible();
      await card(page, Z_CENTRE).click();
      await expect(page.getByRole("region", { name: m.panel.label })).toBeVisible();
      await checkPage(page, locale);
      await shot(page, `${locale.code}-${viewport.width}`);
      await page.getByRole("button", { name: m.panel.editShape }).click();
      await expect(corners(page)).toHaveCount(4);
      await checkPage(page, locale);
      await shot(page, `${locale.code}-${viewport.width}-drawing`);
      expect(api.unexpected).toEqual([]);
    });
  }
}

test("BO-13 DR18 the cards say state and counts with their plurals, search and filter", async ({
  page,
}) => {
  await setup(page);
  await page.goto("/fr/zones");
  await expect(card(page, Z_CENTRE)).toContainText("9 livreurs, 68 commandes aujourd'hui");
  await expect(card(page, Z_LAC)).toContainText("1 livreur, 1 commande aujourd'hui");
  await expect(card(page, Z_MARSA)).toContainText(fr.state.inactive);
  await page.getByLabel(fr.list.search).fill("marsa");
  await expect(page.locator("[data-zone-card]")).toHaveCount(1);
  await page.getByLabel(fr.list.search).fill("");
  await button(page, fr.list.active).click();
  await expect(page.locator("[data-zone-card]")).toHaveCount(2);
  await button(page, fr.list.inactive).click();
  await expect(page.locator("[data-zone-card]")).toHaveCount(1);
});

test("BO-13 DR18 the address says which zone is selected, from a card or from the map", async ({
  page,
}) => {
  await setup(page);
  await page.goto(`/fr/zones?zone=${Z_MARSA}`);
  const panel = page.getByRole("region", { name: fr.panel.label });
  await expect(panel).toContainText("La Marsa");
  await expect(card(page, Z_MARSA)).toHaveAttribute("aria-pressed", "true");
  await card(page, Z_CENTRE).click();
  await expect(page).toHaveURL(new RegExp(`zone=${Z_CENTRE}`));
  await expect(panel).toContainText("Centre-ville");
  await button(page, fr.map.fit).click();
  const lac = (await map(page).locator(`path[data-zone-shape="${Z_LAC}"]`).boundingBox())!;
  await page.mouse.click(lac.x + lac.width / 2, lac.y + lac.height / 2);
  await expect(page).toHaveURL(new RegExp(`zone=${Z_LAC}`));
  await expect(card(page, Z_LAC)).toHaveAttribute("aria-pressed", "true");
  // #504: the selected card shows its own background, not the plain one of every card.
  const background = (id: string) =>
    card(page, id)
      .locator("> *")
      .evaluate((node) => getComputedStyle(node).backgroundColor);
  expect(await background(Z_LAC)).not.toBe(await background(Z_MARSA));
  await page.reload();
  await expect(panel).toContainText("Lac");
});

test("BO-13 DR18 Direction reads the zones and gets no write button", async ({ page }) => {
  const { api } = await setup(page, { role: "management" });
  await page.goto(`/fr/zones?zone=${Z_CENTRE}`);
  await expect(page.getByRole("region", { name: fr.panel.label })).toContainText("Centre-ville");
  for (const name of [
    fr.draw,
    fr.panel.edit,
    fr.panel.editShape,
    fr.panel.redraw,
    fr.panel.switchOff,
  ])
    await expect(button(page, name)).toHaveCount(0);
  expect(api.unexpected).toEqual([]);
});

test("BO-13 DR18 an Agent has no access and no zone is read", async ({ page }) => {
  const { api } = await setup(page, { role: "agent" });
  await page.goto("/fr/zones");
  await expect(
    page.getByRole("heading", { name: messages.fr.backoffice.noAccess.title }),
  ).toBeVisible();
  expect(api.calls.filter((c) => c.path === "/v1/zones/map")).toEqual([]);
});

test("BO-13 DR18 create a zone by mouse: corners clicked and dragged, the exact POST, no double send", async ({
  page,
}) => {
  const created = zone(Z_NEW, "Ariana Nord", "أريانة الشمالية", "North Ariana", CENTRE.points!, {
    governorate: "Ariana",
  });
  const { writes, state } = await setup(page, {
    write: () => {
      state.items.push(created);
      return saved(created, [], 201);
    },
  });
  await page.goto("/fr/zones");
  await button(page, fr.draw).click();
  await fill(page, "  Ariana Nord ");
  await page.getByLabel(fr.panel.governorate).selectOption("Ariana");
  await save(page).click();
  await expect(page.getByText(fr.drawing.tooFew)).toBeVisible();
  for (const [x, y] of [
    [150, 150],
    [350, 150],
    [350, 300],
    [150, 300],
  ])
    await tap(page, x!, y!);
  await expect(corners(page)).toHaveCount(4);
  const lat = page.getByLabel("Latitude du coin 4");
  const before = await lat.inputValue();
  const handle = (await corners(page).nth(3).boundingBox())!;
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2, handle.y + 60, { steps: 4 });
  await page.mouse.up();
  await expect(corners(page)).toHaveCount(4);
  await expect(lat).not.toHaveValue(before);
  await button(page, fr.drawing.removeLast).click();
  await expect(corners(page)).toHaveCount(3);
  const typed = await Promise.all(
    [1, 2, 3].map(async (n) => ({
      lng: Number(await page.getByLabel(`Longitude du coin ${n}`).inputValue()),
      lat: Number(await page.getByLabel(`Latitude du coin ${n}`).inputValue()),
    })),
  );
  await save(page).dblclick();
  await expect(page.getByText(fr.done.created)).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`zone=${Z_NEW}`));
  expect(writes).toHaveLength(1);
  expect(writes[0]!.body).toEqual({
    name: "Ariana Nord",
    name_ar: "أريانة الشمالية",
    name_en: "North Ariana",
    governorate: "Ariana",
    active: true,
    points: typed,
  });
});

test("BO-13 DR18 create a zone with the keyboard only, with commas, arrows and Delete", async ({
  page,
}) => {
  const created = zone(Z_NEW, "Ariana Nord", "أريانة الشمالية", "North Ariana", CENTRE.points!);
  const { writes } = await setup(page, { write: () => saved(created, [], 201) });
  await page.goto("/fr/zones");
  await button(page, fr.draw).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: fr.drawing.newTitle })).toBeFocused();
  for (const [label, value] of [
    [fr.panel.nameFr, "Ariana Nord"],
    [fr.panel.nameAr, "أريانة الشمالية"],
    [fr.panel.nameEn, "North Ariana"],
  ]) {
    await page.getByLabel(label!).focus();
    await page.keyboard.type(value!);
  }
  await addByKeyboard(page, "36,85", "10,18");
  await addByKeyboard(page, "36.85", "10.22");
  await addByKeyboard(page, "36.88", "10.22");
  await addByKeyboard(page, "36.88", "10.18");
  await expect(page.getByRole("status").filter({ hasText: "4 coins" })).toBeVisible();
  const lng = page.getByLabel("Longitude du coin 1");
  await corners(page).nth(0).focus();
  await page.keyboard.press("ArrowRight");
  await expect(lng).not.toHaveValue("10.18");
  const nudged = Number(await lng.inputValue());
  await page.keyboard.press("Shift+ArrowRight");
  await expect
    .poll(async () => Number(await lng.inputValue()) - nudged)
    .toBeGreaterThan((nudged - 10.18) * 3);
  await lng.focus();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("10,181");
  await corners(page).nth(3).focus();
  await page.keyboard.press("Delete");
  await expect(corners(page)).toHaveCount(3);
  await expect(corners(page).nth(2)).toBeFocused();
  await save(page).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText(fr.done.created)).toBeVisible();
  expect(writes.map((w) => [w.method, w.path, w.body])).toEqual([
    [
      "POST",
      "/v1/zones",
      {
        name: "Ariana Nord",
        name_ar: "أريانة الشمالية",
        name_en: "North Ariana",
        governorate: "Tunis",
        active: true,
        points: [
          { lng: 10.181, lat: 36.85 },
          { lng: 10.22, lat: 36.85 },
          { lng: 10.22, lat: 36.88 },
        ],
      },
    ],
  ]);
});

test("BO-13 DR18 Escape leaves the drawing, after a question when there is work", async ({
  page,
}) => {
  await setup(page);
  await page.goto("/fr/zones");
  await button(page, fr.draw).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("heading", { name: fr.drawing.newTitle })).toHaveCount(0);
  await button(page, fr.draw).click();
  await tap(page, 150, 150);
  await page.keyboard.press("Escape");
  const dialog = page.getByRole("dialog", { name: fr.leave.title });
  await dialog.getByRole("button", { name: fr.leave.stay }).click();
  await expect(corners(page)).toHaveCount(1);
  await page.keyboard.press("Escape");
  await dialog.getByRole("button", { name: fr.leave.confirm }).click();
  await expect(corners(page)).toHaveCount(0);
  await expect(card(page, Z_CENTRE)).toBeVisible();
});

test("BO-13 the question asked again at once stays open: the late close event of the first one does not shut it", async ({
  page,
}) => {
  await setup(page);
  await page.goto("/fr/zones");
  await button(page, fr.draw).click();
  await tap(page, 150, 150);
  await page.keyboard.press("Escape");
  const dialog = page.getByRole("dialog", { name: fr.leave.title });
  // "Rester", then Escape before the browser has sent the `close` event of the dialog.
  await dialog.getByRole("button", { name: fr.leave.stay }).evaluate(async (stay: HTMLElement) => {
    stay.click();
    await Promise.resolve();
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await new Promise((done) => setTimeout(done, 200));
  });
  await dialog.getByRole("button", { name: fr.leave.confirm }).click();
  await expect(corners(page)).toHaveCount(0);
});

test("BO-13 DR18 redraw: from the corners when there are some, only the points are sent", async ({
  page,
}) => {
  const { writes } = await setup(page, { write: () => saved(CENTRE) });
  await page.goto(`/fr/zones?zone=${Z_CENTRE}`);
  await button(page, fr.panel.editShape).click();
  await expect(corners(page)).toHaveCount(4);
  await expect(map(page).locator(`path[data-zone-shape="${Z_CENTRE}"]`)).toHaveCount(0);
  await expect(map(page).locator("path[data-zone-shape]")).toHaveCount(2);
  await page.getByLabel("Latitude du coin 3").fill("36,83");
  await save(page).click();
  await expect(page.getByText(fr.done.saved)).toBeVisible();
  const points = CENTRE.points!.map((p, i) => (i === 2 ? { ...p, lat: 36.83 } : p));
  expect(writes.map((w) => [w.method, w.path, w.body])).toEqual([
    ["PATCH", `/v1/zones/${Z_CENTRE}`, { points }],
  ]);
});

test("BO-13 DR18 redraw a délégation: empty, with the old outline as a guide", async ({ page }) => {
  await setup(page);
  await page.goto(`/fr/zones?zone=${Z_LAC}`);
  await button(page, fr.panel.redraw).click();
  await expect(corners(page)).toHaveCount(0);
  await expect(page.getByTestId("zone-guide")).toBeAttached();
  await expect(page.getByText(fr.drawing.replaced)).toBeVisible();
});

test("BO-13 DR18 sides that cross are flagged live and block Save", async ({ page }) => {
  const { writes } = await setup(page);
  await page.goto("/fr/zones");
  await button(page, fr.draw).click();
  await fill(page);
  await tap(page, 150, 150);
  await tap(page, 350, 300);
  await tap(page, 350, 150);
  await tap(page, 150, 300);
  await expect(page.getByText(fr.drawing.crossing)).toBeVisible();
  await expect(page.getByTestId("zone-crossing")).toHaveCount(2);
  await expect(save(page)).toBeDisabled();
  await shot(page, "fr-1440-crossing");
  await button(page, fr.drawing.removeLast).click();
  await expect(page.getByText(fr.drawing.crossing)).toHaveCount(0);
  await expect(save(page)).toBeEnabled();
  expect(writes).toEqual([]);
});

test("BO-13 DR18 a name already taken, a refused outline and a cut keep the drawing", async ({
  page,
}) => {
  const refused = (status: number, name: string, reason: string) => ({
    status,
    body: {
      error: {
        code: status === 422 ? "RULE_REFUSED" : "VALIDATION_FAILED",
        message: "SERVER TEXT, never shown",
        fields: [{ name, reason }],
        trace_id: "tr-e2e",
      },
    },
  });
  const replies: Reply[] = [
    refused(422, "name", "zoneNameTaken"),
    refused(400, "points", "badOutline"),
    "abort",
    apiError(403, "ACCESS_DENIED"),
  ];
  const { writes } = await setup(page, { write: (_, n) => replies[n] });
  await page.goto("/fr/zones");
  await button(page, fr.draw).click();
  await fill(page, "Lac");
  await tap(page, 150, 150);
  await tap(page, 350, 150);
  await tap(page, 350, 300);
  await save(page).click();
  await expect(page.getByLabel(fr.panel.nameFr)).toHaveAttribute("aria-invalid", "true");
  await expect(page.getByText(fr.errors.nameTaken)).toBeVisible();
  await page.getByLabel(fr.panel.nameFr).fill("Lac 2");
  await expect(page.getByText(fr.errors.nameTaken)).toHaveCount(0);
  await save(page).click();
  await expect(page.getByText(fr.errors.badOutline.replace("{max}", "2"))).toBeVisible();
  await save(page).click();
  await expect(page.getByText(UNSURE)).toBeVisible();
  await save(page).click();
  await expect(page.getByText(fr.errors.forbidden)).toBeVisible();
  await expect(corners(page)).toHaveCount(3);
  await expect(page.getByLabel(fr.panel.nameFr)).toHaveValue("Lac 2");
  expect(writes).toHaveLength(4);
});

test("BO-13: a zone saved without an answer is said to be perhaps saved, and the list shows it", async ({
  page,
}) => {
  const { state } = await setup(page, {
    write: () => {
      state.items = [...state.items, { ...LAC, id: Z_NEW, name: "Lac Sud" }];
      return "abort";
    },
  });
  await page.goto("/fr/zones");
  await button(page, fr.draw).click();
  await fill(page, "Lac Sud");
  await tap(page, 150, 150);
  await tap(page, 350, 150);
  await tap(page, 350, 300);
  await expect(card(page, Z_NEW)).toHaveCount(0);
  await save(page).click();
  await expect(page.getByText(UNSURE)).toBeVisible();
  await expect(corners(page)).toHaveCount(3);
  await button(page, fr.form.cancel).click();
  await page.getByRole("dialog").getByRole("button", { name: fr.leave.confirm }).click();
  await expect(card(page, Z_NEW)).toBeVisible();
});

for (const then of ["sent again", "closed"] as const) {
  test(`BO-13: the zone of a lost answer is in the list when the first read fails too (${then})`, async ({
    page,
  }) => {
    const { state } = await setup(page, {
      write: (_, n) => {
        if (n > 0) {
          const fields = [{ name: "name", reason: "zoneNameTaken" }];
          const error = { code: "RULE_REFUSED", message: "x", fields, trace_id: "tr-e2e" };
          return { status: 422, body: { error } };
        }
        state.items = [...state.items, { ...LAC, id: Z_NEW, name: "Lac Sud" }];
        return "abort";
      },
    });
    await page.goto("/fr/zones");
    await button(page, fr.draw).click();
    await fill(page, "Lac Sud");
    await tap(page, 150, 150);
    await tap(page, 350, 150);
    await tap(page, 350, 300);
    let cut = 0;
    await page.route(/\/v1\/zones\/map/, (route) => {
      cut += 1;
      return route.abort();
    });
    await save(page).click();
    await expect(page.getByText(UNSURE)).toBeVisible();
    await expect.poll(() => cut).toBeGreaterThan(0);
    // The connection is back.
    await page.unroute(/\/v1\/zones\/map/);
    if (then === "sent again") {
      await save(page).click();
      await expect(page.getByText(UNSURE)).toHaveCount(0);
    }
    await button(page, fr.form.cancel).click();
    await page.getByRole("dialog").getByRole("button", { name: fr.leave.confirm }).click();
    await expect(card(page, Z_NEW)).toBeVisible();
  });
}

test("BO-13 DR18 switch off asks first, switch on does not, and the overlaps are named", async ({
  page,
}) => {
  const off = { ...CENTRE, active: false };
  const { writes, state } = await setup(page, {
    write: (_, n) => {
      const next = n === 0 ? off : CENTRE;
      state.items = [next, LAC, MARSA];
      return saved(next, n === 0 ? [] : [LAC, MARSA]);
    },
  });
  await page.goto(`/fr/zones?zone=${Z_CENTRE}`);
  await expect(button(page, fr.panel.switchOff)).toHaveClass(/border-danger/);
  await button(page, fr.panel.switchOff).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText(fr.switchOff.text);
  await dialog.getByRole("button", { name: fr.switchOff.cancel }).click();
  expect(writes).toEqual([]);
  await button(page, fr.panel.switchOff).click();
  await expect(dialog.getByRole("button", { name: fr.switchOff.confirm })).toHaveClass(
    /border-danger/,
  );
  await dialog.getByRole("button", { name: fr.switchOff.confirm }).click();
  await expect(page.getByText(fr.done.switchedOff)).toBeVisible();
  await expect(card(page, Z_CENTRE)).toContainText(fr.state.inactive);
  await button(page, fr.panel.switchOn).click();
  await expect(page.getByText(fr.done.switchedOn)).toBeVisible();
  await expect(page.getByText(/Lac et La Marsa\. Dans la partie commune/)).toBeVisible();
  expect(writes.map((w) => w.body)).toEqual([{ active: false }, { active: true }]);
});

test("BO-13 DR18 edit the names and the governorate: only what changed is sent", async ({
  page,
}) => {
  const renamed = { ...CENTRE, name_en: "Old town", governorate: "Manouba" };
  const { writes } = await setup(page, { write: () => saved(renamed) });
  await page.goto(`/fr/zones?zone=${Z_CENTRE}`);
  await button(page, fr.panel.edit).click();
  await page.getByLabel(fr.panel.nameEn).fill("Old town");
  await page.getByLabel(fr.panel.governorate).selectOption("Manouba");
  await save(page).click();
  await expect(page.getByText(fr.done.saved)).toBeVisible();
  expect(writes.map((w) => w.body)).toEqual([{ name_en: "Old town", governorate: "Manouba" }]);
});

const signInAgain = async (page: Page) => {
  await page.getByLabel(/E-mail professionnel/).fill("nadia@fastgo.example");
  await page.getByLabel("Mot de passe", { exact: true }).fill("a long password");
  await page.getByLabel(/Code de l'application/).fill("123456");
  await page.getByRole("button", { name: messages.fr.backoffice.signIn.submit }).click();
};

/** The live socket of the shell: `end` closes it as the gateway does for an ended session. */
async function fakeSocket(page: Page) {
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket("**/v1/live", (ws) => {
    sockets.push(ws);
  });
  return {
    end: async () => {
      const n = sockets.length;
      await expect.poll(() => sockets.length).toBeGreaterThanOrEqual(Math.max(n, 1));
      await sockets[sockets.length - 1]!.close({ code: 4401, reason: "session ended" });
    },
  };
}

/** Holds every write until `release()`. */
async function holdWrites(page: Page, reply: { status: number; body?: unknown }) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  await page.route(/\/v1\/zones(\/(?!map)[^/]+)?$/, async (route) => {
    await gate;
    await route.fulfill({
      status: reply.status,
      contentType: "application/json",
      body: JSON.stringify(reply.body),
    });
  });
  return () => release();
}

for (const other of [false, true]) {
  test(`BO-13 a drawing survives a session ended by the live socket, ${other ? "not for another account" : "for the same account"}`, async ({
    page,
  }) => {
    const socket = await fakeSocket(page);
    const { api } = await setup(page);
    await page.goto("/fr/zones");
    await button(page, fr.draw).click();
    await fill(page);
    await tap(page, 150, 150);
    await tap(page, 350, 150);
    api.me = null;
    api.signIn = { status: 201, body: me(other ? "operations" : "logistics") };
    await socket.end();
    await expect(page).toHaveURL(/\/fr\/connexion/);
    await signInAgain(page);
    await expect(card(page, Z_CENTRE).or(corners(page).first())).toBeVisible();
    await expect(corners(page)).toHaveCount(other ? 0 : 2);
    if (!other) await expect(page.getByLabel(fr.panel.nameFr)).toHaveValue("Ariana Nord");
  });
}

for (const how of ["cancel", "save"] as const) {
  test(`BO-13 no drawing comes back after a ${how}, then a session ended by the socket`, async ({
    page,
  }) => {
    const socket = await fakeSocket(page);
    const { api } = await setup(page, { write: () => saved(CENTRE) });
    await page.goto(`/fr/zones?zone=${Z_CENTRE}`);
    await button(page, fr.panel.editShape).click();
    await page.getByLabel("Latitude du coin 3").fill("36,83");
    if (how === "save") {
      await save(page).click();
      await expect(page.getByText(fr.done.saved)).toBeVisible();
    } else {
      await button(page, fr.form.cancel).click();
      await page.getByRole("dialog").getByRole("button", { name: fr.leave.confirm }).click();
    }
    const reads = () => api.calls.filter((c) => c.path === "/v1/me").length;
    const before = reads();
    await socket.end();
    await expect.poll(reads).toBeGreaterThan(before);
    await expect(card(page, Z_CENTRE)).toBeVisible();
    await expect(corners(page)).toHaveCount(0);
  });
}

test("BO-13 a pending save locks the drawing, the form and the map edits", async ({ page }) => {
  await setup(page);
  const release = await holdWrites(page, saved(CENTRE));
  await page.goto("/fr/zones");
  await button(page, fr.draw).click();
  await fill(page);
  await tap(page, 150, 150);
  await tap(page, 350, 150);
  await tap(page, 350, 300);
  const lng = page.getByLabel("Longitude du coin 1");
  const before = await lng.inputValue();
  await save(page).click();
  for (const control of [
    page.getByLabel(fr.panel.nameFr),
    page.getByLabel(fr.panel.governorate),
    lng,
    button(page, fr.drawing.removeLast),
    button(page, fr.drawing.restart),
    button(page, fr.drawing.add),
    button(page, fr.drawing.addCenter),
  ])
    await expect(control).toBeDisabled();
  await tap(page, 150, 300);
  await corners(page).first().focus();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Delete");
  await expect(corners(page)).toHaveCount(3);
  await expect(lng).toHaveValue(before);
  release();
  await expect(page.getByText(fr.done.created)).toBeVisible();
});

test("BO-13 a slow Activer also locks the other write buttons", async ({ page }) => {
  await setup(page);
  const release = await holdWrites(page, saved(MARSA));
  await page.goto(`/fr/zones?zone=${Z_MARSA}`);
  await button(page, fr.panel.switchOn).click();
  for (const name of [fr.draw, fr.panel.edit, fr.panel.editShape, fr.panel.switchOn])
    await expect(button(page, name)).toBeDisabled();
  release();
  await expect(page.getByText(fr.done.switchedOn)).toBeVisible();
  await expect(button(page, fr.draw)).toBeEnabled();
});

test("BO-13 focus goes to the panel after a cancel and to the notice after a save", async ({
  page,
}) => {
  await setup(page, { write: () => saved(CENTRE) });
  await page.goto("/fr/zones");
  const focused = page.locator(":focus");
  await button(page, fr.draw).click();
  await button(page, fr.form.cancel).click();
  await expect(focused).toHaveAttribute("data-focus-home", "list");
  await card(page, Z_CENTRE).click();
  await button(page, fr.panel.editShape).click();
  await button(page, fr.form.cancel).click();
  await expect(focused).toHaveAttribute("data-focus-home", "panel");
  await button(page, fr.panel.edit).click();
  await button(page, fr.form.cancel).click();
  await expect(focused).toHaveAttribute("data-focus-home", "panel");
  await button(page, fr.panel.edit).click();
  await page.getByLabel(fr.panel.nameEn).fill("Old town");
  await save(page).click();
  await expect(focused).toContainText(fr.done.saved);
  await button(page, fr.panel.editShape).click();
  await page.getByLabel("Latitude du coin 3").fill("36,83");
  await save(page).click();
  await expect(focused).toContainText(fr.done.saved);
});

test("BO-13 R201 a shape over 2 degrees is flagged live and blocks Save", async ({ page }) => {
  const { writes } = await setup(page);
  await page.goto("/fr/zones");
  await button(page, fr.draw).click();
  await fill(page);
  await addByKeyboard(page, "36", "10");
  await addByKeyboard(page, "36", "12,5");
  await addByKeyboard(page, "36,1", "10");
  await expect(page.getByText(fr.drawing.tooWide.replace("{max}", "2"))).toBeVisible();
  await expect(save(page)).toBeDisabled();
  await page.getByLabel("Longitude du coin 2").fill("10,5");
  await expect(save(page)).toBeEnabled();
  expect(writes).toEqual([]);
});

test("BO-13 a focused corner is always brought into view", async ({ page }) => {
  await setup(page);
  await page.goto("/fr/zones");
  await button(page, fr.draw).click();
  await addByKeyboard(page, "36.8", "10.2");
  await addByKeyboard(page, "34", "14");
  const visible = async (n: number) => {
    const box = (await map(page).boundingBox())!;
    const c = (await corners(page).nth(n).boundingBox())!;
    const x = c.x + c.width / 2;
    const y = c.y + c.height / 2;
    return x > box.x && x < box.x + box.width && y > box.y && y < box.y + box.height;
  };
  await corners(page).nth(1).focus();
  await expect.poll(() => visible(1)).toBe(true);
  await corners(page).nth(0).focus();
  await expect.poll(() => visible(0)).toBe(true);
  for (let i = 0; i < 40; i++) await page.keyboard.press("Shift+ArrowRight");
  await expect.poll(() => visible(0)).toBe(true);
});

const dispatchLink = (page: Page) =>
  page.getByRole("link", { name: messages.fr.backoffice.nav.items.dispatch, exact: true });
const unloadAsks = (page: Page) =>
  page.evaluate(() => {
    const e = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(e);
    return e.defaultPrevented;
  });

test("BO-13 a sidebar link during a drawing asks first, and so does a reload", async ({ page }) => {
  await setup(page);
  await page.goto("/fr/zones");
  await button(page, fr.draw).click();
  expect(await unloadAsks(page)).toBe(false);
  await tap(page, 150, 150);
  expect(await unloadAsks(page)).toBe(true);
  await dispatchLink(page).click();
  const dialog = page.getByRole("dialog", { name: fr.leave.title });
  await dialog.getByRole("button", { name: fr.leave.stay }).click();
  await expect(page).toHaveURL(/\/fr\/zones/);
  await expect(corners(page)).toHaveCount(1);
  await dispatchLink(page).click();
  await dialog.getByRole("button", { name: fr.leave.confirm }).click();
  await expect(page).toHaveURL(/\/fr\/dispatch/);
});

test("BO-13 another card or a new drawing during a changed names edit asks first", async ({
  page,
}) => {
  await setup(page);
  await page.goto(`/fr/zones?zone=${Z_CENTRE}`);
  await button(page, fr.panel.edit).click();
  await card(page, Z_LAC).click();
  await expect(page).toHaveURL(new RegExp(`zone=${Z_LAC}`));
  await button(page, fr.panel.edit).click();
  await page.getByLabel(fr.panel.nameEn).fill("Lagoon");
  const dialog = page.getByRole("dialog", { name: fr.leave.editTitle });
  for (const act of [() => card(page, Z_CENTRE).click(), () => button(page, fr.draw).click()]) {
    await act();
    await dialog.getByRole("button", { name: fr.leave.editStay }).click();
    await expect(page.getByLabel(fr.panel.nameEn)).toHaveValue("Lagoon");
    await expect(page).toHaveURL(new RegExp(`zone=${Z_LAC}`));
  }
  await card(page, Z_CENTRE).click();
  await dialog.getByRole("button", { name: fr.leave.confirm }).click();
  await expect(page).toHaveURL(new RegExp(`zone=${Z_CENTRE}`));
  await expect(page.getByRole("region", { name: fr.panel.label })).toContainText("Centre-ville");
});

for (const where of ["new", "edit"] as const) {
  test(`BO-13 zoneNameTaken marks each named field and focuses the first (${where})`, async ({
    page,
  }) => {
    const fields = ["name_en", "name_ar"].map((name) => ({ name, reason: "zoneNameTaken" }));
    await setup(page, {
      write: () => ({
        status: 422,
        body: { error: { code: "RULE_REFUSED", message: "x", fields, trace_id: "tr-e2e" } },
      }),
    });
    await page.goto(`/fr/zones?zone=${Z_CENTRE}`);
    if (where === "new") {
      await button(page, fr.draw).click();
      await fill(page);
      await tap(page, 150, 150);
      await tap(page, 350, 150);
      await tap(page, 350, 300);
    } else {
      await button(page, fr.panel.edit).click();
      await page.getByLabel(fr.panel.nameEn).fill("Lake");
    }
    await save(page).click();
    const [nameFr, ar, en] = [fr.panel.nameFr, fr.panel.nameAr, fr.panel.nameEn].map((l) =>
      page.getByLabel(l),
    );
    await expect(ar!).toBeFocused();
    await expect(ar!).toHaveAttribute("aria-invalid", "true");
    await expect(en!).toHaveAttribute("aria-invalid", "true");
    await expect(nameFr!).not.toHaveAttribute("aria-invalid", "true");
    await expect(page.getByText(fr.errors.nameTaken)).toHaveCount(2);
    await ar!.fill("حي آخر");
    await expect(page.getByText(fr.errors.nameTaken)).toHaveCount(1);
  });
}

const zonesLink = (page: Page) =>
  page.getByRole("link", { name: messages.fr.backoffice.nav.items.zones, exact: true });

for (const changed of [true, false]) {
  test(`BO-13 the Zones link during ${changed ? "a changed" : "an unchanged"} names edit leaves no dead card`, async ({
    page,
  }) => {
    await setup(page);
    await page.goto(`/fr/zones?zone=${Z_CENTRE}`);
    await button(page, fr.panel.edit).click();
    if (changed) await page.getByLabel(fr.panel.nameEn).fill("Old town");
    await zonesLink(page).click();
    const dialog = page.getByRole("dialog", { name: fr.leave.editTitle });
    if (changed) {
      await dialog.getByRole("button", { name: fr.leave.editStay }).click();
      await expect(page).toHaveURL(new RegExp(`zone=${Z_CENTRE}`));
      await expect(page.getByLabel(fr.panel.nameEn)).toHaveValue("Old town");
      await zonesLink(page).click();
      await dialog.getByRole("button", { name: fr.leave.confirm }).click();
    }
    await expect(page).toHaveURL(/\/fr\/zones$/);
    await expect(page.getByLabel(fr.panel.nameEn)).toHaveCount(0);
    await card(page, Z_CENTRE).click();
    const panel = page.getByRole("region", { name: fr.panel.label });
    await expect(panel).toContainText("Centre-ville");
    await card(page, Z_LAC).click();
    await expect(panel).toContainText("Lac");
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });
}

test("BO-13 browser Back during a changed names edit drops the edit for good", async ({ page }) => {
  await setup(page);
  await page.goto(`/fr/zones?zone=${Z_CENTRE}`);
  await zonesLink(page).click();
  await expect(page).toHaveURL(/\/fr\/zones$/);
  await card(page, Z_LAC).click();
  await button(page, fr.panel.edit).click();
  await page.getByLabel(fr.panel.nameEn).fill("Lagoon");
  // #537: Back asks first. `history.back()`, since `goBack()` waits for the navigation that is held.
  await page.evaluate(() => history.back());
  const dialog = page.getByRole("dialog", { name: fr.leave.editTitle });
  await dialog.getByRole("button", { name: fr.leave.editStay }).click();
  await expect(page.getByLabel(fr.panel.nameEn)).toHaveValue("Lagoon");
  await page.evaluate(() => history.back());
  await dialog.getByRole("button", { name: fr.leave.confirm }).click();
  const panel = page.getByRole("region", { name: fr.panel.label });
  await expect(panel).toContainText("Centre-ville");
  expect(await unloadAsks(page)).toBe(false);
  await page.goForward();
  await expect(panel).toContainText("Lac");
  await expect(page.getByLabel(fr.panel.nameEn)).toHaveCount(0);
  await card(page, Z_CENTRE).click();
  await expect(panel).toContainText("Centre-ville");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

// #668: the browser sends a dialog's `close` event a moment after it closed. Here it comes right after Back asked, before the screen drew.
test("BO-13 #668 browser Back right after stay asks again, whenever the closed dialog reports", async ({
  page,
}) => {
  await setup(page);
  await page.goto(`/fr/zones?zone=${Z_CENTRE}`);
  await zonesLink(page).click();
  await expect(page).toHaveURL(/\/fr\/zones$/);
  await card(page, Z_LAC).click();
  await button(page, fr.panel.edit).click();
  await page.getByLabel(fr.panel.nameEn).fill("Lagoon");
  await page.evaluate(() => history.back());
  const dialog = page.getByRole("dialog", { name: fr.leave.editTitle });
  await expect(dialog).toBeVisible();
  await page.evaluate(() => {
    const hold = (event: Event) => {
      event.stopImmediatePropagation();
      window.removeEventListener("close", hold, true);
      const { navigation } = window as unknown as { navigation: EventTarget };
      const report = () => {
        event.target?.dispatchEvent(new Event("close"));
        document.body.dataset.reported = "yes";
      };
      navigation.addEventListener("navigate", report, { once: true });
      document.body.dataset.held = "yes";
    };
    window.addEventListener("close", hold, true);
  });
  await dialog.getByRole("button", { name: fr.leave.editStay }).click();
  await expect(page.locator("body")).toHaveAttribute("data-held", "yes");
  await page.evaluate(() => history.back());
  await expect(page.locator("body")).toHaveAttribute("data-reported", "yes");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: fr.leave.confirm }).click();
  await expect(page).toHaveURL(new RegExp(`zone=${Z_CENTRE}`));
});

test("BO-13 #668 the Back button pressed again while the question is open keeps the edit and asks", async ({
  page,
}) => {
  await setup(page);
  await page.goto(`/fr/zones?zone=${Z_CENTRE}`);
  await zonesLink(page).click();
  await expect(page).toHaveURL(/\/fr\/zones$/);
  await card(page, Z_LAC).click();
  await button(page, fr.panel.edit).click();
  await page.getByLabel(fr.panel.nameEn).fill("Lagoon");
  const address = page.url();
  await pressBack(page, 4);
  const dialog = page.getByRole("dialog", { name: fr.leave.editTitle });
  await dialog.getByRole("button", { name: fr.leave.editStay }).click();
  await expect(page.getByLabel(fr.panel.nameEn)).toHaveValue("Lagoon");
  expect(page.url()).toBe(address);
  expect(await unloadAsks(page)).toBe(true);
  await pressBack(page, 2);
  await dialog.getByRole("button", { name: fr.leave.confirm }).click();
  const panel = page.getByRole("region", { name: fr.panel.label });
  await expect(panel).toContainText("Centre-ville");
  await expect(page).toHaveURL(new RegExp(`zone=${Z_CENTRE}`));
  expect(await unloadAsks(page)).toBe(false);
  await page.goForward();
  await expect(panel).toContainText("Lac");
  await expect(page.getByLabel(fr.panel.nameEn)).toHaveCount(0);
});

test("BO-13 #537 browser Back asks for each edit, also for the entry an earlier edit was left for", async ({
  page,
}) => {
  await setup(page);
  await page.goto(`/fr/zones?zone=${Z_CENTRE}`);
  const dialog = page.getByRole("dialog", { name: fr.leave.editTitle });
  for (let round = 0; round < 2; round++) {
    await zonesLink(page).click();
    await expect(page).toHaveURL(/\/fr\/zones$/);
    await card(page, Z_LAC).click();
    await button(page, fr.panel.edit).click();
    await page.getByLabel(fr.panel.nameEn).fill("Lagoon");
    await page.evaluate(() => history.back());
    await dialog.getByRole("button", { name: fr.leave.confirm }).click();
    await expect(page).toHaveURL(new RegExp(`zone=${Z_CENTRE}`));
  }
});

test("BO-13 the Zones link during a changed redraw asks first, then leaves", async ({ page }) => {
  await setup(page);
  await page.goto(`/fr/zones?zone=${Z_CENTRE}`);
  await button(page, fr.panel.editShape).click();
  await page.getByLabel("Latitude du coin 3").fill("36,83");
  await zonesLink(page).click();
  const dialog = page.getByRole("dialog", { name: fr.leave.title });
  await dialog.getByRole("button", { name: fr.leave.stay }).click();
  await expect(page).toHaveURL(new RegExp(`zone=${Z_CENTRE}`));
  await expect(corners(page)).toHaveCount(4);
  await zonesLink(page).click();
  await dialog.getByRole("button", { name: fr.leave.confirm }).click();
  await expect(page).toHaveURL(/\/fr\/zones$/);
  await expect(corners(page)).toHaveCount(0);
  await card(page, Z_CENTRE).click();
  await expect(page.getByRole("region", { name: fr.panel.label })).toContainText("Centre-ville");
});

const FAILURES: [string, Reply, string][] = [
  ["503", apiError(503, "UNAVAILABLE"), UNSURE],
  [
    "400",
    {
      status: 400,
      body: {
        error: {
          code: "VALIDATION_FAILED",
          message: "x",
          fields: [{ name: "points", reason: "badOutline" }],
          trace_id: "tr-e2e",
        },
      },
    },
    fr.errors.badOutline.replace("{max}", "2"),
  ],
  ["network", "abort", UNSURE],
];

for (const [how, reply, message] of FAILURES) {
  test(`BO-13 after a ${how} the focus is on the error, in the drawing and the names form`, async ({
    page,
  }) => {
    const { writes } = await setup(page, { write: () => reply });
    await page.goto(`/fr/zones?zone=${Z_CENTRE}`);
    const focused = page.locator(":focus");
    await button(page, fr.panel.editShape).click();
    await page.getByLabel("Latitude du coin 3").fill("36,83");
    await save(page).focus();
    await page.keyboard.press("Enter");
    await expect.poll(() => writes.length).toBe(1);
    await expect(save(page)).toBeEnabled();
    await expect(focused).toContainText(message);
    await button(page, fr.form.cancel).click();
    await page.getByRole("dialog").getByRole("button", { name: fr.leave.confirm }).click();
    await button(page, fr.panel.edit).click();
    await page.getByLabel(fr.panel.nameEn).fill("Old town");
    // The names form has no outline of its own: a refused outline has no message there, and the focus goes to Save.
    const there = how === "400" ? fr.form.save : message;
    for (const from of [save(page), page.getByLabel(fr.panel.nameEn)]) {
      const n = writes.length;
      await from.focus();
      await page.keyboard.press("Enter");
      await expect.poll(() => writes.length).toBe(n + 1);
      await expect(save(page)).toBeEnabled();
      await expect(focused).toContainText(there);
    }
  });
}

test("BO-13 sign-out during unsaved work asks first", async ({ page }) => {
  await setup(page);
  await page.goto(`/fr/zones?zone=${Z_CENTRE}`);
  await button(page, fr.panel.edit).click();
  await page.getByLabel(fr.panel.nameEn).fill("Old town");
  const signOut = async () => {
    const out = button(page, messages.fr.backoffice.shell.signOut);
    if (!(await out.isVisible())) await page.getByRole("button", { name: /Nadia B\./ }).click();
    await out.click();
  };
  const dialog = page.getByRole("dialog", { name: fr.leave.editTitle });
  await signOut();
  await dialog.getByRole("button", { name: fr.leave.editStay }).click();
  await expect(page).toHaveURL(/\/fr\/zones/);
  await expect(page.getByLabel(fr.panel.nameEn)).toHaveValue("Old town");
  await signOut();
  await dialog.getByRole("button", { name: fr.leave.confirm }).click();
  await expect(page).toHaveURL(/\/fr\/connexion/);
});

test("GES-09 A17 the capacity: badge, panel line, change, empty and a bad number", async ({
  page,
}) => {
  const { writes, state } = await setup(page, {
    write: () => saved({ ...CENTRE, daily_capacity: 40 }),
  });
  state.items = [{ ...CENTRE, daily_capacity: 30, stops_today: 26, load: "low" }, LAC, MARSA];
  await page.goto(`/fr/zones?zone=${Z_CENTRE}`);
  const panel = page.getByRole("region", { name: fr.panel.label });
  await expect(card(page, Z_CENTRE)).toContainText(fr.load.low);
  await expect(card(page, Z_CENTRE)).toContainText(fr.state.active);
  await expect(panel).toContainText("26 arrêts prévus aujourd'hui sur 30");
  await card(page, Z_LAC).click();
  await expect(panel).toContainText(fr.panel.noCapacity);
  await card(page, Z_CENTRE).click();
  // the panel follows the address: an edit opened before it has changed belongs to the zone of before, and closes
  await expect(panel).toContainText("26 arrêts prévus aujourd'hui sur 30");
  await button(page, fr.panel.edit).click();
  const field = page.getByLabel(fr.form.capacity);
  await expect(field).toHaveValue("30");
  await field.fill("0");
  await expect(page.getByText(fr.form.capacityInvalid)).toBeVisible();
  await save(page).click();
  await expect(field).toBeFocused();
  expect(writes).toEqual([]);
  await field.fill("40");
  await save(page).click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]!.body).toEqual({ daily_capacity: 40 });
});

test("GES-09 A17 an emptied capacity is sent as none, a new zone sends its own", async ({
  page,
}) => {
  const { writes, state } = await setup(page, { write: () => saved(CENTRE) });
  state.items = [{ ...CENTRE, daily_capacity: 30, stops_today: 31, load: "full" }, LAC, MARSA];
  await page.goto(`/fr/zones?zone=${Z_CENTRE}`);
  await expect(card(page, Z_CENTRE)).toContainText(fr.load.full);
  await button(page, fr.panel.edit).click();
  await page.getByLabel(fr.form.capacity).fill("");
  await save(page).click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]!.body).toEqual({ daily_capacity: null });
  await button(page, fr.draw).click();
  await fill(page);
  await page.getByLabel(fr.form.capacity).fill("25");
  await addByKeyboard(page, "36.86", "10.19");
  await addByKeyboard(page, "36.88", "10.19");
  await addByKeyboard(page, "36.88", "10.21");
  await save(page).click();
  await expect.poll(() => writes.length).toBe(2);
  expect(writes[1]!.body).toMatchObject({ daily_capacity: 25 });
});

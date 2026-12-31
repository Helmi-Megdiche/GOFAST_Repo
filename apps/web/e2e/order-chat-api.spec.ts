import { type Page, type Route, type WebSocketRoute } from "@playwright/test";
import type { components } from "@fastgo/contract";
import { expect, offContract, test } from "./contract";
import { apiError, NOTIFICATIONS, uuid } from "./contract-fixtures";
import { axe, noOverflow } from "./helpers";
import { routeTiles } from "@fastgo/config/e2e/tiles";

/**
 * ESP-07 on the API adapter: the chat with the driver on C03 (client and merchant spaces). Every /v1
 * call and the live channel are answered here; the clock is Playwright's, so the 30 s between two
 * reads are jumped over. Fake names and phones only.
 */

type S = components["schemas"];
type Message = S["OrderChatMessage"];

const NOW = new Date("2026-12-24T13:12:20Z");
const ID = uuid(601);
const CODE = "FG-5A1D-0601";
const ACCOUNT_ID = uuid(1);
const SCRIPT = '<img src=x onerror="window.pwned=1"> https://example.test/a';

const message = (n: number, over: Partial<Message> = {}): Message => ({
  id: uuid(700 + n),
  from: "driver",
  text: `Message ${n}`,
  sent_at: "2026-12-24T13:00:00Z",
  earlier: false,
  ...over,
});

const ORDER: S["Order"] = {
  id: ID,
  tracking_number: CODE,
  address_unconfirmed: false,
  departure: { zone_id: uuid(11), zone_name: "Tunis" },
  arrival: { zone_id: uuid(12), zone_name: "Ariana" },
  pickup_slot: { start_at: "2026-12-24T08:00:00Z", end_at: "2026-12-24T10:00:00Z" },
  status: "in_transit",
  service: "express",
  payment_mode: "cashPickup",
  freight_payer: "sender",
  total_millimes: 12500,
  cod_total_millimes: 0,
  lines: [{ kind: "base", unit_millimes: 12500, count: 1, millimes: 12500 }],
  created_at: "2026-12-24T08:00:00Z",
  eta_at: "2026-12-24T13:20:00Z",
  sender: { name: "Amel Test", phone: "+21698000001", address: "1 rue A", city: "Tunis" },
  recipient: { name: "Nour Test", phone: "+21698000002", address: "2 rue B", city: "Ariana" },
  parcels: [
    {
      id: uuid(21),
      index: 1,
      barcode: "BC-1",
      type: "medium",
      weight_declared_g: 1500,
      weight_measured_g: null,
      weight_tolerance_g: 500,
      proof_level: "codeOrPhotoWithPosition",
      proof_at: null,
      status: "in_transit",
      attempts: 0,
      cod_millimes: 0,
    },
  ],
  loss_reported: false,
  cancel: null,
  cancel_option: { option: "none", fee_millimes: null },
  fragile: false,
};

type Options = {
  kind?: "customer" | "merchant";
  chat?: Partial<S["OrderChat"]>;
  /** The live channel never gets ready. */
  down?: boolean;
};

async function setup(page: Page, { kind = "customer", chat, down = false }: Options = {}) {
  const merchant = kind === "merchant";
  const state = {
    chat: {
      state: "open",
      driver_first_name: "Sami",
      unread: 0,
      messages: [],
      ...chat,
    } as S["OrderChat"],
    chatReads: 0,
    failReads: false,
    /** What the next sends answer, then 201. */
    refusals: [] as { status: number; reason?: string }[],
    sends: [] as { key: string | null; text: string }[],
    /** The next sends are stored, but their answer never comes. */
    lostAnswers: 0,
    /** The keys already used: replayed, nothing more is stored. */
    keys: new Map<string, Message>(),
    read: [] as string[],
    sockets: [] as WebSocketRoute[],
    unexpected: [] as string[],
  };
  await page.clock.install({ time: NOW });
  await routeTiles(page, false);
  await page.addInitScript(
    (session) => localStorage.setItem("fg.mock.session", JSON.stringify(session)),
    {
      accountId: ACCOUNT_ID,
      userId: ACCOUNT_ID,
      role: merchant ? "admin" : null,
      kind,
      contract: merchant ? "validated" : null,
      phoneVerified: true,
      maskedPhone: "+216 55 ••• 456",
    },
  );
  await page.routeWebSocket("**/v1/live", (ws) => {
    state.sockets.push(ws);
    if (down) void ws.close();
    else ws.send(JSON.stringify({ type: "ready", at: NOW.toISOString(), heartbeat_seconds: 3600 }));
  });
  await page.route("**/v1/**", async (route: Route) => {
    const request = route.request();
    const key = `${request.method()} ${new URL(request.url()).pathname}`;
    let body: unknown;
    if (key === `GET /v1/orders/${ID}/chat`) {
      state.chatReads += 1;
      if (state.failReads) return route.fulfill({ status: 500, json: apiError(500) });
      body = state.chat;
    } else if (key === `POST /v1/orders/${ID}/chat/messages`) {
      const { text } = request.postDataJSON() as { text: string };
      state.sends.push({ key: request.headers()["idempotency-key"] ?? null, text });
      const refusal = state.refusals.shift();
      if (refusal)
        return route.fulfill({
          status: refusal.status,
          json: apiError(
            refusal.status,
            refusal.reason ? [{ name: "chat", reason: refusal.reason }] : [],
          ),
        });
      const used = state.sends.at(-1)!.key!;
      const sent =
        state.keys.get(used) ?? message(50 + state.sends.length, { from: "customer", text });
      if (!state.keys.has(used))
        state.chat = { ...state.chat, messages: [...state.chat.messages, sent] };
      state.keys.set(used, sent);
      if (state.lostAnswers > 0) {
        state.lostAnswers -= 1;
        return route.abort();
      }
      return route.fulfill({ status: 201, json: { id: sent.id, sent_at: sent.sent_at } });
    } else if (key === `PUT /v1/orders/${ID}/chat/read`) {
      state.read.push((request.postDataJSON() as { up_to: string }).up_to);
      state.chat = { ...state.chat, unread: 0 };
      return route.fulfill({ status: 204 });
    } else if (key === "GET /v1/me")
      body = {
        account_id: ACCOUNT_ID,
        user_id: ACCOUNT_ID,
        kind,
        role: merchant ? "admin" : null,
        contract: merchant ? "validated" : null,
        phone_verified: true,
        email_verified: false,
        password_set: true,
        name: "Nour H.",
        phone: "+21655123456",
        email: null,
        google: false,
        locale: "fr",
        notifications: NOTIFICATIONS,
        suspended: false,
      };
    else if (key === "GET /v1/orders") body = { items: [ORDER], next_cursor: null };
    else if (key === `GET /v1/orders/${ID}`) body = { ...ORDER, events: [] };
    else if (key === `GET /v1/orders/${ID}/driver`)
      body = {
        state: "onTheWay",
        can_call: false,
        first_name: "Sami",
        position: null,
        destination: null,
      };
    else if (key === `GET /v1/orders/${ID}/proofs`) body = { items: [] };
    else if (key === `GET /v1/orders/${ID}/cash-receipts`) body = { items: [] };
    else if (key === `GET /v1/tracking/${CODE}`)
      body = {
        status: "in_transit",
        eta_at: null,
        history: [{ status: "in_transit", at: "2026-12-24T12:52:00Z" }],
        from_city: "Tunis",
        to_city: "Ariana",
        parcel_count: 1,
        parcel_outcomes: ["in_transit"],
      };
    else {
      state.unexpected.push(key);
      return route.fulfill({
        status: 501,
        headers: offContract("not faked by this spec: the test fails on state.unexpected"),
      });
    }
    return route.fulfill({ status: 200, json: body });
  });
  return state;
}

const PATH = (locale = "fr", space = "compte") => `/${locale}/${space}/commandes/${CODE}`;
const openButton = (page: Page) => page.getByRole("button", { name: /Contacter le livreur/ });
const card = (page: Page) => page.getByRole("region", { name: /Messages avec/ });
const field = (page: Page) => card(page).getByRole("textbox", { name: "Votre message" });
const send = (page: Page) => card(page).getByRole("button", { name: /Envoyer|Envoi/ });
const log = (page: Page) => card(page).getByRole("log");
const write = async (page: Page, text: string) => {
  await field(page).fill(text);
  await send(page).click();
};
const live = (state: { sockets: WebSocketRoute[] }, orderId = ID, n = 1) =>
  state.sockets.at(-1)!.send(
    JSON.stringify({
      type: "event",
      id: `event-${n}`,
      name: "order.message",
      at: NOW.toISOString(),
      data: { order_id: orderId, from: "driver" },
    }),
  );

test("ESP-07 opens the chat from the button and sends a message", async ({ page }) => {
  const state = await setup(page);
  await page.goto(PATH());
  await expect(openButton(page)).toHaveAttribute("aria-expanded", "false");
  await openButton(page).click();
  await expect(page.getByRole("heading", { name: "Messages avec Sami" })).toBeFocused();
  await expect(card(page)).toContainText("Aucun message pour le moment.");
  await send(page).click();
  await expect(card(page).getByRole("alert")).toHaveText("Écrivez un message.");
  expect(state.sends).toEqual([]);
  await field(page).fill("Bonjour");
  await field(page).press("Enter");
  await expect(field(page)).toHaveValue("Bonjour\n");
  expect(state.sends).toEqual([]);
  await send(page).click();
  await expect(log(page).getByRole("listitem")).toContainText("Bonjour");
  await expect(log(page)).toContainText("Vous");
  await expect(field(page)).toHaveValue("");
  expect(state.sends.map((s) => s.text)).toEqual(["Bonjour"]);
  expect(state.unexpected).toEqual([]);
});

test("ESP-07 shows a driver message the live channel tells of, and marks it read", async ({
  page,
}) => {
  const state = await setup(page);
  await page.goto(PATH());
  await openButton(page).click();
  await expect.poll(() => state.sockets.length).toBe(1);
  state.chat = { ...state.chat, unread: 1, messages: [message(1, { text: "Je suis en bas" })] };
  live(state);
  await expect(log(page)).toContainText("Je suis en bas");
  await expect(log(page)).toContainText("Livreur");
  await expect.poll(() => state.read).toEqual([uuid(701)]);
  // The channel is connected: nothing is polled.
  const reads = state.chatReads;
  await page.clock.fastForward(90_000);
  expect(state.chatReads).toBe(reads);
});

test("ESP-07 starts open when there are messages, and an event of another order reads nothing", async ({
  page,
}) => {
  const state = await setup(page, { chat: { messages: [message(1)] } });
  await page.goto(PATH());
  await expect(log(page)).toContainText("Message 1");
  await expect.poll(() => state.sockets.length).toBe(1);
  await expect.poll(() => state.chatReads).toBeGreaterThanOrEqual(2);
  await page.waitForTimeout(300);
  const reads = state.chatReads;
  live(state, uuid(999));
  await page.waitForTimeout(500);
  expect(state.chatReads).toBe(reads);
  live(state, ID, 2);
  await expect.poll(() => state.chatReads).toBe(reads + 1);
});

test("ESP-07 counts the unread messages on the closed button", async ({ page }) => {
  const state = await setup(page);
  await page.goto(PATH());
  await expect(openButton(page)).toBeVisible();
  await expect.poll(() => state.sockets.length).toBe(1);
  state.chat = { ...state.chat, unread: 2, messages: [message(1), message(2)] };
  live(state);
  await expect(openButton(page)).toContainText("Messages non lus : 2");
  expect(state.read).toEqual([]);
  await openButton(page).click();
  await expect.poll(() => state.read).toEqual([uuid(702)]);
});

test("ESP-07 reads every 30 s while the channel is down, and says when a read fails", async ({
  page,
}) => {
  const state = await setup(page, { down: true, chat: { messages: [message(1)] } });
  await page.goto(PATH());
  await expect(log(page)).toContainText("Message 1");
  state.chat = { ...state.chat, messages: [message(1), message(2)] };
  await page.clock.fastForward(30_000);
  await expect(log(page)).toContainText("Message 2");
  state.failReads = true;
  await page.clock.fastForward(30_000);
  await expect(card(page)).toContainText("Les messages ne sont peut-être pas à jour.");
  await expect(log(page)).toContainText("Message 2");
});

test("ESP-07 a closed chat with no message shows nothing and opens no channel", async ({
  page,
}) => {
  const state = await setup(page, { chat: { state: "closed", driver_first_name: null } });
  await page.goto(PATH());
  await expect.poll(() => state.chatReads).toBeGreaterThan(0);
  await expect(page.getByRole("heading", { name: "Trajet" })).toBeVisible();
  await page.clock.fastForward(90_000);
  await expect(openButton(page)).toHaveCount(0);
  await expect(card(page)).toHaveCount(0);
  expect(state.sockets).toHaveLength(0);
});

test("ESP-07 a closed chat with messages is read only", async ({ page }) => {
  const state = await setup(page, {
    chat: { state: "closed", driver_first_name: null, messages: [message(1)] },
  });
  await page.goto(PATH());
  await expect(card(page)).toContainText("Messages avec le livreur");
  await expect(card(page)).toContainText("Aucune livraison en cours");
  await expect(card(page).getByRole("textbox")).toHaveCount(0);
  await page.clock.fastForward(90_000);
  expect(state.sockets).toHaveLength(0);
});

test("ESP-07 keeps the text after each refusal and sends the same text with the same key", async ({
  page,
}) => {
  const state = await setup(page);
  state.refusals = [
    { status: 500 },
    { status: 429 },
    { status: 409, reason: "chatFull" },
    { status: 500 },
  ];
  await page.goto(PATH());
  await openButton(page).click();
  const error = card(page).getByRole("alert");
  await write(page, "Sonnez deux fois");
  await expect(error).toContainText("Vérifiez votre connexion");
  await expect(send(page)).toBeFocused();
  await expect(field(page)).toHaveAccessibleDescription(/Vérifiez votre connexion/);
  await send(page).click();
  await expect(error).toContainText("trop de messages à la suite");
  await send(page).click();
  await expect(error).toContainText("nombre maximal de messages");
  await field(page).fill("Sonnez une fois");
  await expect(error).toHaveCount(0);
  await send(page).click();
  await expect(error).toContainText("Vérifiez votre connexion");
  await send(page).click();
  await expect(field(page)).toHaveValue("");
  const keys = state.sends.map((s) => s.key);
  expect(new Set(keys.slice(0, 3)).size).toBe(1);
  expect(keys[3]).not.toBe(keys[0]);
  expect(keys[4]).toBe(keys[3]);
});

test("ESP-07 R202 a lost answer: the stored message is not said as unsent, and the same text later is a new message", async ({
  page,
}) => {
  const state = await setup(page);
  state.lostAnswers = 1;
  await page.goto(PATH());
  await openButton(page).click();
  await write(page, "Oui");
  await expect(card(page).getByRole("log")).toContainText("Oui");
  await expect(field(page)).toHaveValue("");
  await expect(card(page).getByRole("alert")).toHaveCount(0);
  await write(page, "Oui");
  await expect(card(page).getByRole("listitem")).toHaveCount(2);
  await expect(field(page)).toHaveValue("");
  expect(state.sends[1]!.key).not.toBe(state.sends[0]!.key);
});

test("ESP-07 R202 a text cleared after a failed send, then written again, takes a new key", async ({
  page,
}) => {
  const state = await setup(page);
  state.refusals = [{ status: 500 }];
  await page.goto(PATH());
  await openButton(page).click();
  await write(page, "Oui");
  await expect(card(page).getByRole("alert")).toContainText("Vérifiez votre connexion");
  await field(page).fill("");
  await write(page, "Oui");
  await expect(field(page)).toHaveValue("");
  expect(state.sends[1]!.key).not.toBe(state.sends[0]!.key);
});

test("ESP-07 closing while a message is written keeps the text and says it", async ({ page }) => {
  const state = await setup(page);
  state.refusals = [{ status: 409, reason: "chatClosed" }];
  await page.goto(PATH());
  await openButton(page).click();
  await field(page).fill("J'arrive");
  state.chat = { ...state.chat, state: "closed", driver_first_name: null };
  await send(page).click();
  await expect(card(page).getByRole("alert")).toContainText("la livraison n'est plus en cours");
  await expect(card(page)).toContainText("J'arrive");
  await expect(card(page)).toContainText("Aucune livraison en cours");
  await expect(card(page).getByRole("textbox")).toHaveCount(0);
});

test("ESP-07 sets apart an earlier delivery attempt", async ({ page }) => {
  await setup(page, {
    chat: {
      messages: [message(1, { earlier: true, sent_at: "2026-12-22T09:00:00Z" }), message(2)],
    },
  });
  await page.goto(PATH());
  const items = log(page).getByRole("listitem");
  await expect(items).toHaveText([
    "Tentative de livraison précédente",
    /22 décembre.*Message 1$/,
    "Cette livraison",
    /^Livreur 14\s?h\s?00\s*Message 2$/,
  ]);
});

test("ESP-07 the thread stays at the newest message unless scrolled up", async ({ page }) => {
  const many = Array.from({ length: 20 }, (_, i) => message(i + 1));
  const state = await setup(page, { chat: { messages: many } });
  await page.goto(PATH());
  await expect(log(page)).toContainText("Message 20");
  const gap = () => log(page).evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  await expect.poll(gap).toBeLessThan(2);
  await expect.poll(() => state.sockets.length).toBe(1);
  state.chat = { ...state.chat, messages: [...many, message(21)] };
  live(state);
  await expect(log(page)).toContainText("Message 21");
  await expect.poll(gap).toBeLessThan(2);
  await log(page).evaluate((el) => (el.scrollTop = 0));
  state.chat = { ...state.chat, messages: [...many, message(21), message(22)] };
  live(state, ID, 2);
  await expect(log(page)).toContainText("Message 22");
  expect(await log(page).evaluate((el) => el.scrollTop)).toBe(0);
});

test("ESP-07 the merchant space names the company's side", async ({ page }) => {
  const state = await setup(page, { kind: "merchant" });
  await page.goto(PATH("fr", "pro"));
  await openButton(page).click();
  await write(page, "Bonjour");
  await expect(log(page)).toContainText("Votre entreprise");
  expect(state.unexpected).toEqual([]);
});

test("ESP-07 shows a script-like text as text, never as a link", async ({ page }) => {
  await setup(page, { chat: { messages: [message(1, { text: SCRIPT })] } });
  await page.goto(PATH());
  await expect(log(page)).toContainText(SCRIPT);
  await expect(log(page).locator("img, a")).toHaveCount(0);
  expect(await page.evaluate(() => (window as { pwned?: number }).pwned)).toBeUndefined();
});

const NAMES = {
  fr: /Messages avec Sami/,
  ar: /الرسائل مع Sami/,
  en: /Messages with Sami/,
} as const;

for (const locale of ["fr", "ar", "en"] as const)
  for (const width of [1440, 360])
    for (const scheme of ["light", "dark"] as const)
      test(`ESP-07 passes axe with no overflow, ${locale} ${scheme} at ${width}px`, async ({
        page,
      }) => {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme: scheme });
        await setup(page, {
          chat: {
            unread: 0,
            messages: [
              message(1, { earlier: true, sent_at: "2026-12-22T09:00:00Z" }),
              message(2, { text: "x".repeat(200) }),
              message(3, { from: "customer" }),
            ],
          },
        });
        await page.goto(PATH(locale));
        await expect(page.getByRole("region", { name: NAMES[locale] })).toBeVisible();
        await expect(page.locator("html")).toHaveAttribute("data-theme", scheme);
        expect(await noOverflow(page)).toBeLessThanOrEqual(0);
        expect(await axe(page), "axe violations").toEqual([]);
      });

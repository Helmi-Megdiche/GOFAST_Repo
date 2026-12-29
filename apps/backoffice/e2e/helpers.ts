import { expect, type Page } from "@playwright/test";
import type { components } from "@fastgo/contract";
import { axe as sharedAxe } from "@fastgo/config/e2e/axe";
import { routeTiles } from "@fastgo/config/e2e/tiles";

/** The shared check, read from the top of the page: further down, the top bar covers part of the control that slides under it. */
export async function axe(page: Page) {
  const scrolled = await page.evaluate(() => window.scrollY);
  await page.evaluate(() => window.scrollTo(0, 0));
  const violations = await sharedAxe(page);
  await page.evaluate((y) => window.scrollTo(0, y), scrolled);
  return violations;
}

/** The three languages and the two widths of every page check (CLAUDE.md: mobile first, fr / ar / en). */
export const LOCALES = [
  { code: "fr", dir: "ltr" },
  { code: "ar", dir: "rtl" },
  { code: "en", dir: "ltr" },
] as const;
export const VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 360, height: 800 },
] as const;

/** A person as GET /v1/me and the sign-in answer them. Fake names only. */
export const me = (role: string | null, over: Record<string, unknown> = {}) => ({
  account_id: `acc-${role ?? "none"}`,
  user_id: `acc-${role ?? "none"}`,
  kind: "staff",
  role,
  contract: null,
  phone_verified: true,
  name: "Nadia B.",
  phone: "+21620123456",
  email: "nadia@fastgo.example",
  google: false,
  locale: "fr",
  notifications: {},
  ...over,
});
export const customer = () => me("individual", { kind: "customer", name: "Nour H." });

/** A 1x1 png, the body of a fake photo. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const NO_SERVICES: components["schemas"]["ServiceCatalog"] = {
  offers: [],
  parcel_types: [],
  forbidden_objects: null,
  extras: [],
  terms: {
    quote_validity_minutes: 15,
    claim_report_delay_hours: 48,
    claim_answer_hours: 48,
    promise_express_hours: 12,
    promise_standard_days: 1,
  },
  zones: [],
};

type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | "abort";
export type Call = {
  method: string;
  path: string;
  search: string;
  body: unknown;
  headers: Record<string, string>;
};

const unauthorized = {
  error: {
    code: "AUTH_REQUIRED",
    message: "SERVER TEXT, never shown",
    fields: [{ name: "identifier", reason: "invalidCredentials" }],
    trace_id: "tr-e2e",
  },
};

/** An error answer in the contract shape, never a bare status. */
export const apiError = (status: number, code: string): Reply => ({
  status,
  body: { error: { code, message: "SERVER TEXT, never shown", fields: [], trace_id: "tr-e2e" } },
});

/**
 * A fake /v1: GET /v1/me answers the person of `state.me` (401 when null), POST /v1/staff/sessions answers `state.signIn` (and the person
 * becomes `state.me` on a 201), DELETE /v1/sessions ends it (`state.signOut`: 204 by default; a 2xx or a 401 ends the session, anything else keeps it). Every call is recorded; anything else is a failure of the test.
 */
export async function fakeApi(
  page: Page,
  initial: {
    me?: ReturnType<typeof me> | null;
    signIn?: Reply;
    signOut?: Reply;
    /** GET /v1/orders: a reply, or a function of the query (a page per cursor). */
    orders?: Reply | ((query: URLSearchParams) => Reply);
    /** GET /v1/orders/{id}: a reply, or a function of the id. */
    order?: Reply | ((id: string) => Reply);
    /** GET /v1/dashboard: a reply, or a function of the query. */
    dashboard?: Reply | ((query: URLSearchParams) => Reply);
    /** GET /v1/dashboard/money: zeros unless the test says otherwise. */
    dashboardMoney?: Reply;
    /** GET /v1/dispatch/queue: a reply, or a function of the query. */
    queue?: Reply | ((query: URLSearchParams) => Reply);
    /** GET /v1/dispatch/map (BOR1): a reply, or a function of the call number (0 is the first). Default: no driver, no ride. */
    map?: Reply | ((n: number) => Reply);
    /** GET /v1/dispatch/zones (BOR1): default none. */
    zones?: Reply;
    /** GET /v1/dispatch/drivers: a reply, or a function of the query. */
    drivers?: Reply | ((query: URLSearchParams) => Reply);
    /** POST /v1/dispatch/assignments: a reply, or a function of the call number (0 is the first). */
    assign?: Reply | ((n: number) => Reply);
    /** POST /v1/orders/{id}/confirm and /cancel (26c-2): a reply, or a function of the id and the body. Not given: a failure of the test. */
    confirm?: Reply | ((id: string, body: unknown) => Reply);
    cancel?: Reply | ((id: string, body: unknown) => Reply);
    /** POST /v1/orders/{id}/reschedule (26c-5). */
    reschedule?: Reply | ((id: string, body: unknown) => Reply);
    /** GET /v1/failed-pickups (BOR5, A09 travel fees): default none. */
    failedPickups?: Reply | ((query: URLSearchParams) => Reply);
    /** POST /v1/failed-pickups/{id}/fee: a reply, or a function of the id and the body. Not given: a failure of the test. */
    pickupFee?: Reply | ((id: string, body: unknown) => Reply);
    /** GET /v1/parcels (26c-5, A09 failed deliveries): a reply, or a function of the query. */
    parcels?: Reply | ((query: URLSearchParams) => Reply);
    /** GET /v1/photos/{id}: a reply, or a function of the id. Default: a 1x1 png. */
    photo?: Reply | ((id: string) => Reply);
    /** POST /v1/parcels/{id}/retry and /return (26c-5): a reply, or a function of the step, the id and the body. Not given: a failure of the test. */
    parcelMove?: Reply | ((step: "retry" | "return", id: string, body: unknown) => Reply);
    /** Wait this long before answering a POST of an order action, to see the busy state. */
    actionDelayMs?: number;
    /** Any other route (drivers, zones, devices): the first handler that answers wins. Gets the call, body included. */
    handlers?: ((call: Call) => Reply | undefined)[];
    /** GET /v1/cash-sessions: a reply, or a function of the query. */
    cash?: Reply | ((query: URLSearchParams) => Reply);
    /** POST /v1/cash-sessions/{id}/count and /resolve: a reply, or a function of the step and the call. */
    cashStep?: Reply | ((step: "count" | "resolve", call: Call) => Reply);
  } = {},
) {
  const state = {
    me: initial.me ?? null,
    signIn: initial.signIn ?? ({ status: 401, body: unauthorized } as Reply),
    // DELETE /v1/sessions: 204 unless the test says otherwise. A 2xx or a 401 ends the session; anything else leaves it alive.
    signOut: initial.signOut ?? ({ status: 204 } as Reply),
    orders:
      initial.orders ??
      ({ status: 200, body: { items: [], next_cursor: null } } as
        Reply | ((query: URLSearchParams) => Reply)),
    order: initial.order ?? ({ status: 404 } as Reply | ((id: string) => Reply)),
    dashboard:
      initial.dashboard ?? ({ status: 404 } as Reply | ((query: URLSearchParams) => Reply)),
    dashboardMoney:
      initial.dashboardMoney ??
      ({
        status: 200,
        body: {
          month: "2026-12",
          revenue_millimes: 0,
          cod_with_drivers_millimes: 0,
          cod_to_pay_out_millimes: 0,
          read_at: "2026-12-15T09:19:00Z",
        },
      } as Reply),
    queue:
      initial.queue ??
      ({ status: 200, body: { items: [], next_cursor: null } } as
        Reply | ((query: URLSearchParams) => Reply)),
    drivers:
      initial.drivers ??
      ({ status: 200, body: { items: [] } } as Reply | ((query: URLSearchParams) => Reply)),
    map:
      initial.map ??
      ({
        status: 200,
        body: { at: "2026-12-18T10:00:00Z", lost_after_seconds: 300, drivers: [], rides: [] },
      } as Reply | ((n: number) => Reply)),
    zones: initial.zones ?? ({ status: 200, body: { items: [] } } as Reply),
    assign: initial.assign ?? ({ status: 201, body: {} } as Reply | ((n: number) => Reply)),
    confirm: initial.confirm,
    cancel: initial.cancel,
    reschedule: initial.reschedule,
    failedPickups:
      initial.failedPickups ??
      ({ status: 200, body: { items: [], next_cursor: null } } as
        Reply | ((query: URLSearchParams) => Reply)),
    pickupFee: initial.pickupFee,
    parcels:
      initial.parcels ??
      ({ status: 200, body: { items: [], next_cursor: null } } as
        Reply | ((query: URLSearchParams) => Reply)),
    photo: initial.photo,
    parcelMove: initial.parcelMove,
    handlers: initial.handlers ?? [],
    cash:
      initial.cash ??
      ({ status: 200, body: { items: [], next_cursor: null } } as
        Reply | ((query: URLSearchParams) => Reply)),
    cashStep: initial.cashStep ?? ({ status: 404 } as Reply | ((s: never, c: Call) => Reply)),
    calls: [] as Call[],
    unexpected: [] as string[],
  };
  // CMD-02: no street map file unless a spec serves it (`routeTiles(page)` after this call).
  await routeTiles(page, false);
  await page.route("**/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    let body: unknown;
    try {
      body = request.postDataJSON();
    } catch {
      body = undefined;
    }
    const call: Call = { method: request.method(), path, search: url.search, body, headers: {} };
    // Not enumerable: specs that compare whole calls with toEqual keep working; a spec that wants a header reads it.
    Object.defineProperty(call, "headers", { value: request.headers(), enumerable: false });
    state.calls.push(call);
    const json = (reply: Exclude<Reply, "abort">) =>
      route.fulfill({
        status: reply.status,
        contentType: "application/json",
        headers: reply.headers,
        body: reply.body === undefined ? "" : JSON.stringify(reply.body),
      });
    if (request.method() === "GET" && path === "/v1/me")
      return state.me
        ? json({ status: 200, body: state.me })
        : json({ status: 401, body: unauthorized });
    if (request.method() === "POST" && path === "/v1/staff/sessions") {
      if (state.signIn === "abort") return route.abort("connectionfailed");
      if (state.signIn.status === 201) state.me = state.signIn.body as ReturnType<typeof me>;
      return json(state.signIn);
    }
    if (request.method() === "DELETE" && path === "/v1/sessions") {
      if (state.signOut === "abort") return route.abort("connectionfailed");
      if (
        (state.signOut.status >= 200 && state.signOut.status < 300) ||
        state.signOut.status === 401
      )
        state.me = null;
      return state.signOut.status === 204 ? route.fulfill({ status: 204 }) : json(state.signOut);
    }
    // ZB7 BO-08 (A03 "Note interne"): no note unless a handler of the spec says otherwise. Before the order routes, which share the prefix.
    if (request.method() === "GET" && /^\/v1\/orders\/[^/]+\/notes$/.test(path)) {
      for (const handler of state.handlers) {
        const reply = handler(call);
        if (reply === "abort") return route.abort("connectionfailed");
        if (reply) return json(reply);
      }
      return json({ status: 200, body: { items: [] } });
    }
    if (request.method() === "GET" && (path === "/v1/orders" || path.startsWith("/v1/orders/"))) {
      const pick = path === "/v1/orders" ? state.orders : state.order;
      const reply =
        typeof pick === "function"
          ? (pick as (arg: never) => Reply)(
              (path === "/v1/orders" ? url.searchParams : path.split("/").pop()) as never,
            )
          : pick;
      if (reply === "abort") return route.abort("connectionfailed");
      return json(reply);
    }
    if (request.method() === "GET" && path === "/v1/dashboard") {
      const pick = state.dashboard;
      const reply = typeof pick === "function" ? pick(url.searchParams) : pick;
      if (reply === "abort") return route.abort("connectionfailed");
      return json(reply);
    }
    if (request.method() === "GET" && path === "/v1/dashboard/money") {
      if (state.dashboardMoney === "abort") return route.abort("connectionfailed");
      return json(state.dashboardMoney);
    }
    if (request.method() === "GET" && path === "/v1/dispatch/queue") {
      const reply = typeof state.queue === "function" ? state.queue(url.searchParams) : state.queue;
      if (reply === "abort") return route.abort("connectionfailed");
      return json(reply);
    }
    if (request.method() === "GET" && path === "/v1/dispatch/map") {
      const n = state.calls.filter((c) => c.path === "/v1/dispatch/map").length - 1;
      const reply = typeof state.map === "function" ? state.map(n) : state.map;
      if (reply === "abort") return route.abort("connectionfailed");
      return json(reply);
    }
    if (request.method() === "GET" && path === "/v1/dispatch/zones") {
      if (state.zones === "abort") return route.abort("connectionfailed");
      return json(state.zones);
    }
    if (request.method() === "GET" && path === "/v1/dispatch/drivers") {
      const reply =
        typeof state.drivers === "function" ? state.drivers(url.searchParams) : state.drivers;
      if (reply === "abort") return route.abort("connectionfailed");
      return json(reply);
    }
    if (request.method() === "POST" && path === "/v1/dispatch/assignments") {
      const n =
        state.calls.filter((c) => c.method === "POST" && c.path === "/v1/dispatch/assignments")
          .length - 1;
      const reply = typeof state.assign === "function" ? state.assign(n) : state.assign;
      if (reply === "abort") return route.abort("connectionfailed");
      return json(reply);
    }
    if (request.method() === "GET" && path === "/v1/failed-pickups") {
      const pick = state.failedPickups;
      const reply = typeof pick === "function" ? pick(url.searchParams) : pick;
      if (reply === "abort") return route.abort("connectionfailed");
      return json(reply);
    }
    const fee = /^\/v1\/failed-pickups\/([^/]+)\/fee$/.exec(path);
    if (request.method() === "POST" && fee && state.pickupFee !== undefined) {
      const pick = state.pickupFee;
      const reply = typeof pick === "function" ? pick(fee[1]!, body) : pick;
      if (initial.actionDelayMs) await new Promise((r) => setTimeout(r, initial.actionDelayMs));
      if (reply === "abort") return route.abort("connectionfailed");
      return json(reply);
    }
    if (request.method() === "GET" && path === "/v1/parcels") {
      const reply =
        typeof state.parcels === "function" ? state.parcels(url.searchParams) : state.parcels;
      if (reply === "abort") return route.abort("connectionfailed");
      return json(reply);
    }
    if (request.method() === "GET" && path.startsWith("/v1/photos/")) {
      const pick = state.photo;
      const reply = typeof pick === "function" ? pick(path.split("/").pop()!) : pick;
      if (reply === "abort") return route.abort("connectionfailed");
      if (reply) return json(reply);
      return route.fulfill({ status: 200, contentType: "image/png", body: PNG });
    }
    const move = /^\/v1\/parcels\/([^/]+)\/(retry|return)$/.exec(path);
    if (request.method() === "POST" && move && state.parcelMove !== undefined) {
      const pick = state.parcelMove;
      const reply =
        typeof pick === "function" ? pick(move[2] as "retry" | "return", move[1]!, body) : pick;
      if (initial.actionDelayMs) await new Promise((r) => setTimeout(r, initial.actionDelayMs));
      if (reply === "abort") return route.abort("connectionfailed");
      return json(reply);
    }
    const action = /^\/v1\/orders\/([^/]+)\/(confirm|cancel|reschedule)$/.exec(path);
    if (request.method() === "POST" && action) {
      const pick = state[action[2] as "confirm" | "cancel" | "reschedule"];
      if (pick !== undefined) {
        const reply = typeof pick === "function" ? pick(action[1]!, body) : pick;
        if (initial.actionDelayMs) await new Promise((r) => setTimeout(r, initial.actionDelayMs));
        if (reply === "abort") return route.abort("connectionfailed");
        return json(reply);
      }
    }
    for (const handler of state.handlers) {
      const reply = handler(call);
      if (reply === "abort") return route.abort("connectionfailed");
      if (reply) return json(reply);
    }
    // A11: the claims count of a customer record (BO-10): no claim unless a handler of the spec says otherwise.
    if (
      request.method() === "GET" &&
      path === "/v1/tickets/queue" &&
      url.searchParams.has("customer_record_id")
    )
      return json({
        status: 200,
        body: {
          items: [],
          next_cursor: null,
          counts: { open: 0, mine: 0, due_soon: 0, resolved: 0 },
        },
      });
    // A02: the zone list of the orders filter: empty unless a handler of the spec says otherwise.
    if (request.method() === "GET" && path === "/v1/services")
      return json({ status: 200, body: NO_SERVICES });
    // GES-10: A25 reads the quotes behind its "Devis" tab: none unless a handler of the spec says otherwise.
    if (request.method() === "GET" && path === "/v1/merchant-quotes")
      return json({ status: 200, body: { items: [], next_cursor: null } });
    // GES-09: A07 reads what is due and the load of the zones: nothing unless a handler of the spec says otherwise.
    if (
      request.method() === "GET" &&
      (path === "/v1/recurring-rounds/due" || path === "/v1/zones/load")
    )
      return json({
        status: 200,
        body: { day: url.searchParams.get("day") ?? "2026-12-24", items: [] },
      });
    // RA7: the bell of the shell reads the alerts on every page: none unless a handler of the spec says otherwise.
    if (request.method() === "GET" && path === "/v1/alerts")
      return json({ status: 200, body: { items: [], next_cursor: null, open_count: 0 } });
    // XA2: the promo codes tab of A25 is mounted with the others: no code unless a handler of the spec says otherwise.
    if (request.method() === "GET" && path === "/v1/promo-codes")
      return json({ status: 200, body: { items: [], next_cursor: null } });
    // BOR6 (#443, A06): no unanswered offer unless a handler of the spec says otherwise.
    if (request.method() === "GET" && path === "/v1/dispatch/offers")
      return json({ status: 200, body: { items: [], next_cursor: null } });
    // BO-15 XA6 (A06): no automatic choice unless a handler of the spec says otherwise.
    if (request.method() === "GET" && path === "/v1/dispatch/choices")
      return json({ status: 200, body: { items: [] } });
    if (request.method() === "GET" && path === "/v1/cash-sessions") {
      const reply = typeof state.cash === "function" ? state.cash(url.searchParams) : state.cash;
      if (reply === "abort") return route.abort("connectionfailed");
      return json(reply);
    }
    const step = /^\/v1\/cash-sessions\/[^/]+\/(count|resolve)$/.exec(path);
    if (request.method() === "POST" && step) {
      const pick = state.cashStep;
      const reply =
        typeof pick === "function" ? (pick as (s: string, c: Call) => Reply)(step[1]!, call) : pick;
      if (reply === "abort") return route.abort("connectionfailed");
      return json(reply);
    }
    // CMD-02 (A04): no délégation shape, the search off, and every délégation served; a pin is served by no zone.
    if (request.method() === "GET" && path === "/v1/zone-outlines")
      return json({ status: 200, body: { items: [] } });
    if (request.method() === "POST" && path === "/v1/address-searches")
      return json({ status: 200, body: { available: false, suggestions: [] } });
    if (request.method() === "POST" && path === "/v1/zone-checks") {
      const zone = (body as { zone_id?: string }).zone_id;
      return json({
        status: 200,
        body: zone
          ? { status: "in_zone", zone_id: zone, services: ["express", "standard", "scheduled"] }
          : { status: "out_of_zone", zone_id: null, services: [] },
      });
    }
    state.unexpected.push(`${request.method()} ${path}`);
    return route.fulfill({ status: 500, body: "unexpected" });
  });
  return state;
}

/** The alerts of the page, not Next's own route announcer (it is a role="alert" too). */
export const alertOf = (page: Page) => page.locator("main").getByRole("alert");

export const overflow = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

/**
 * The answers of `path` stop after their headers: the body never comes, until the request itself is aborted (as a real stalled network).
 * page.route can only send whole answers, so the page's own fetch is replaced. Call it before the first goto.
 */
export async function stallBody(page: Page, path: string) {
  await page.addInitScript((stalled) => {
    const real = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname !== stalled) return real(request);
      const body = new ReadableStream({
        start: (controller) =>
          request.signal.addEventListener("abort", () =>
            controller.error(new DOMException("aborted", "AbortError")),
          ),
      });
      return new Response(body, { headers: { "content-type": "application/json" } });
    };
  }, path);
}

/** The closed lists whose chosen line is wider than their box: a browser cuts it without a sign (QB3, the weeks at 360 px). */
const cutLists = (page: Page) =>
  page.evaluate(() => {
    const pen = document.createElement("canvas").getContext("2d")!;
    return [...document.querySelectorAll("select")].flatMap((list) => {
      const style = getComputedStyle(list);
      const room =
        list.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      const text = list.selectedOptions[0]?.text ?? "";
      pen.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      return room > 0 && pen.measureText(text).width > room + 1 ? [text] : [];
    });
  });

/** lang and dir from the locale, no horizontal scroll, no list cut, and no axe violation (WCAG 2.0 to 2.2, A and AA). */
export async function checkPage(page: Page, locale: (typeof LOCALES)[number]) {
  const html = page.locator("html");
  await expect(html).toHaveAttribute("lang", locale.code);
  await expect(html).toHaveAttribute("dir", locale.dir);
  expect(await overflow(page), "horizontal overflow in px").toBeLessThanOrEqual(0);
  expect(await cutLists(page), "lists whose chosen line is cut").toEqual([]);
  // BO-01: a rule number means nothing to the person reading. Only the audit log (/journal) prints them.
  if (!page.url().includes("/journal"))
    await expect(page.locator("body")).not.toContainText(/\bR[1-9]\d{2}\b/, { useInnerText: true });
  let violations = await axe(page);
  // Next takes the <title> away for a few ms when the address changes (a card that sets `?zone=`).
  // axe can land in that gap: wait for the title, then read the page again. A page with no title still fails.
  if (violations.some((violation) => violation.id === "document-title")) {
    await expect(page).toHaveTitle(/\S/);
    violations = await axe(page);
  }
  expect(violations, "axe violations").toEqual([]);
}

/** Every resource the policy blocked: the browser's event and its console line. Call before the first goto. */
export async function watchCsp(page: Page): Promise<string[]> {
  const found: string[] = [];
  await page.exposeFunction("reportViolation", (text: string) => found.push(text));
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) => {
      void (window as unknown as { reportViolation: (text: string) => void }).reportViolation(
        `${e.effectiveDirective} ${e.blockedURI}`,
      );
    });
  });
  page.on("console", (message) => {
    if (/Content Security Policy/i.test(message.text())) found.push(message.text());
  });
  return found;
}

/**
 * R202 (#704): a proxy answers 503 to a write the API has done. The API replays an answer by its key; with another key it writes again.
 * `then`: the statuses of the next sends, given before the key is looked up. Returns the keys the page sent.
 */
export async function answerLostToA503(
  page: Page,
  api: { handler: (call: Call) => Reply | undefined },
  path: RegExp,
  then: number[] = [],
) {
  const keys: string[] = [];
  const answers = new Map<string, Exclude<Reply, "abort">>();
  await page.route(path, async (route) => {
    const request = route.request();
    if (request.method() !== "POST") return route.fallback();
    const key = request.headers()["idempotency-key"]!;
    keys.push(key);
    const refused = then[keys.length - 2];
    if (refused !== undefined) return route.fulfill({ status: refused, body: "" });
    const answer =
      answers.get(key) ??
      (api.handler({
        method: "POST",
        path: new URL(request.url()).pathname,
        search: "",
        body: request.postDataJSON(),
        headers: request.headers(),
      }) as Exclude<Reply, "abort">);
    answers.set(key, answer);
    if (keys.length === 1) return route.fulfill({ status: 503, body: "" });
    return route.fulfill({ status: answer.status, json: answer.body });
  });
  return keys;
}

/** The first POST of `path` is done by the API and its answer is cut. For a route with no key: a second send is a new request. */
export async function cutAfterWrite(
  page: Page,
  api: { handler: (call: Call) => Reply | undefined },
  path: RegExp,
) {
  let done = false;
  await page.route(path, (route) => {
    const request = route.request();
    if (done || request.method() !== "POST") return route.fallback();
    done = true;
    api.handler({
      method: "POST",
      path: new URL(request.url()).pathname,
      search: "",
      body: request.postDataJSON(),
      headers: request.headers(),
    });
    return route.abort();
  });
}

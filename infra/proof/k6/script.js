// The k6 script of the load test (ZC5, #235). It knows no address and no secret: load.sh gives both in one file on a tmpfs.
// Timed: the scenarios only, never setup or teardown. A tag never holds an id. No redirect is followed, TLS is always checked.
import encoding from "k6/encoding";
import exec from "k6/execution";
import http from "k6/http";
import { Counter, Gauge, Trend } from "k6/metrics";

const C = JSON.parse(open("/work/config.json"));
const P = C.plan; // null on a sweep
const OPS = P ? P.operations : [];
const OPEN_STATES = ["received", "confirmed", "assigned", "pickup_failed"];
const CUSTOMERS = C.customers.length;

const t = {},
  ok = {},
  refused = {},
  error = {},
  began = {},
  ran = {};
for (const op of OPS) {
  t[op] = new Trend(`t_${op}`, true);
  ok[op] = new Counter(`ok_${op}`);
  refused[op] = new Counter(`refused_${op}`);
  error[op] = new Counter(`error_${op}`);
}
const scenarios = {};
for (const [name, s] of Object.entries(P ? P.scenarios : {})) {
  began[name] = new Counter(`began_${name}`);
  ran[name] = new Counter(`ran_${name}`);
  scenarios[name] = s.options;
}
const setupDone = new Counter("setup_done");
const teardownDone = new Counter("teardown_done");
const ordersLeft = new Counter("orders_left");
const loadMs = new Gauge("load_ms");

export const options = {
  hosts: C.hosts,
  userAgent: "GOFAST-load-test",
  maxRedirects: 0,
  setupTimeout: "180s",
  teardownTimeout: "300s",
  summaryTrendStats: ["med", "p(95)", "max", "count"],
  scenarios: P
    ? scenarios
    : {
        sweep: {
          executor: "shared-iterations",
          vus: 1,
          iterations: 1,
          maxDuration: "1m",
          exec: "sweep",
        },
      },
};

// One request. `who` is a session cookie or null (a visitor). A new cookie jar each time: nobody inherits another's cookie.
function request(surface, method, path, name, { who, body, key, accept } = {}) {
  const headers = { Accept: accept || "application/json", Origin: surface.origin };
  // only the site asks for the staging password
  if (surface === C.site && C.basic) headers.Authorization = `Basic ${encoding.b64encode(C.basic)}`;
  if (who) headers.Cookie = who;
  if (body) headers["Content-Type"] = "application/json";
  if (key) headers["Idempotency-Key"] = key;
  return http.request(method, `${surface.origin}${path}`, body ? JSON.stringify(body) : null, {
    headers,
    jar: new http.CookieJar(),
    redirects: 0,
    timeout: "30s",
    tags: { name },
  });
}

const json = (r) => {
  try {
    return r.json();
  } catch {
    return null;
  }
};

// A timed operation: ok, refused (401, 403, 429) or error (all else, network and timeout included). Returns the body when ok.
function timed(op, want, good, ...args) {
  const [surface, method, path, opts] = args;
  const r = request(surface, method, path, op, opts);
  // what a person waits: the connection too, which is what grows first on a full server
  // (k6 counts connecting and the TLS handshake in `blocked`)
  t[op].add(r.timings.blocked + r.timings.duration);
  const body = good === true ? true : json(r);
  if (r.status === 401 || r.status === 403 || r.status === 429)
    refused[op].add(1); // MUT-refusal
  else if (r.status === want && body && (good === true || good(body))) {
    ok[op].add(1);
    return body;
  } else error[op].add(1);
  return null;
}

// An untimed call of setup: anything unexpected aborts the run.
function must(what, want, ...args) {
  const [surface, method, path, opts] = args;
  const r = request(surface, method, path, "setup", opts);
  const body = json(r);
  if (r.status !== want || !body) throw new Error(`setup: ${what} answered ${r.status}`);
  return body;
}

const day = () => new Date(Date.now() + 86400000).toISOString().slice(0, 10);
const address = (zone) => ({ text: "1 rue du Test", zone_id: zone });
const quoteBody = (zones) => ({
  service: "standard",
  parcel_type: "small",
  parcels: [{ weight_g: 1000 }],
  departure: address(zones[0]),
  arrival: address(zones[1]),
  pickup_start_at: `${day()}T09:00:00Z`,
});
const phone = (n) => `+216200007${String(n + 1).padStart(2, "0")}`;
// A new account may send a few orders a day to one phone (SEC3): its orders go round ten of them.
const recipient = (round) => `+216200006${String(round % 10).padStart(2, "0")}`;
const orderBody = (quote, n, zones, round = 0) => ({
  quote_id: quote.id,
  accepted_total_millimes: quote.total_millimes,
  sender: {
    name: "K6 charge",
    phone: phone(n),
    address: address(zones[0]),
    slot: { start_at: `${day()}T09:00:00Z`, end_at: `${day()}T11:00:00Z` },
  },
  recipient: { name: "K6 charge", phone: recipient(round), address: address(zones[1]) },
  parcel: { type: "small", parcels: [{ weight_g: 1000 }], content: "K6 charge" },
  service: { code: "standard" },
  payment_mode: "cashPickup",
  terms_accepted: true,
});
const isQuote = (b) => b.id && Number.isInteger(b.total_millimes);
const isOrder = (b) => b.id && b.tracking_number;

// The staging password must be asked and the server must say noindex, before any credential is used (as zap/gate.mjs does).
function gate() {
  const r = http.get(`${C.site.origin}/`, {
    jar: new http.CookieJar(),
    redirects: 0,
    timeout: "30s",
    tags: { name: "gate" },
  });
  const noindex = String(r.headers["X-Robots-Tag"] || "").includes("noindex");
  if (!noindex || r.status !== 401) throw new Error("setup: the server does not say it is staging"); // MUT-gate
}

// The firewall must be on, or the run would not measure the real path. A harmless address it always refuses.
function firewall() {
  const r = request(C.site, "GET", "/fr?q=%3Cscript%3Ealert(1)%3C%2Fscript%3E", "firewall");
  if (r.status !== 403) throw new Error(`setup: the firewall is not on (answered ${r.status})`); // MUT-firewall
}

export function setup() {
  if (C.staging) gate();
  ordersLeft.add(0);
  teardownDone.add(0);
  if (!P) return null;
  for (const op of OPS) for (const c of [ok, refused, error]) c[op].add(0);
  for (const name of Object.keys(ran)) for (const c of [began, ran]) c[name].add(0);
  setupDone.add(0);
  firewall();

  const catalog = must("services", 200, C.site, "GET", "/v1/services", {});
  const zones = catalog.zones
    .filter((z) => z.governorate === "Tunis")
    .slice(0, 2)
    .map((z) => z.id);
  if (zones.length < 2) throw new Error("setup: fewer than two zones of Tunis");
  const orders = [];
  for (let n = 0; n < 10; n++) {
    const who = C.customers[n];
    const quote = must("a quote", 201, C.site, "POST", "/v1/quotes", {
      who,
      body: quoteBody(zones),
    });
    const order = must("an order", 201, C.site, "POST", "/v1/orders", {
      who,
      key: crypto.randomUUID(),
      body: orderBody(quote, n, zones),
    });
    if (!isOrder(order)) throw new Error("setup: an order came back without its number");
    orders.push({ id: order.id, number: order.tracking_number });
  }
  setupDone.add(1);
  return { zones, orders, startedAt: Date.now() };
}

const turn = () => exec.scenario.iterationInTest;

export function site() {
  began.site.add(1);
  timed("home", 200, true, C.site, "GET", "/fr", { accept: "text/html" });
  timed("services", 200, (b) => Array.isArray(b.zones), C.site, "GET", "/v1/services", {});
  ran.site.add(1);
}

export function quote(data) {
  began.quote.add(1);
  timed("quote", 201, isQuote, C.site, "POST", "/v1/quotes", { body: quoteBody(data.zones) });
  ran.quote.add(1);
}

export function order(data) {
  began.order.add(1);
  const n = turn() % CUSTOMERS;
  const who = C.customers[n];
  const q = timed("orderQuote", 201, isQuote, C.site, "POST", "/v1/quotes", {
    who,
    body: quoteBody(data.zones),
  });
  const made =
    q &&
    timed("orderCreate", 201, isOrder, C.site, "POST", "/v1/orders", {
      who,
      key: crypto.randomUUID(),
      body: orderBody(q, n, data.zones, Math.floor(turn() / CUSTOMERS)),
    });
  if (made)
    timed(
      "orderCancel",
      200,
      (b) => b.status === "canceled",
      C.site,
      "POST",
      `/v1/orders/${made.id}/cancel`,
      {
        who,
        body: { accepted_fee: "none" },
      },
    );
  ran.order.add(1);
}

export function tracking(data) {
  began.tracking.add(1);
  const { number } = data.orders[turn() % data.orders.length];
  timed("tracking", 200, (b) => b.status, C.site, "GET", `/v1/tracking/${number}`, {});
  ran.tracking.add(1);
}

export function staff(data) {
  began.staff.add(1);
  const who = C.agent;
  timed("staffList", 200, (b) => Array.isArray(b.items), C.backoffice, "GET", "/v1/orders", {
    who,
  });
  const { id } = data.orders[turn() % data.orders.length];
  timed("staffOrder", 200, (b) => b.id === id, C.backoffice, "GET", `/v1/orders/${id}`, { who });
  ran.staff.add(1);
}

// Every open order of one customer, every page. null: the list did not answer.
function openOrders(who) {
  const states = OPEN_STATES.map((s) => `status=${s}`).join("&");
  const ids = [];
  let cursor = null;
  for (let page = 0; page < 200; page++) {
    const more = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
    const r = request(C.site, "GET", `/v1/orders?${states}&limit=100${more}`, "teardown", { who });
    const body = json(r);
    if (r.status !== 200 || !body || !Array.isArray(body.items)) return null;
    for (const o of body.items) ids.push(o.id);
    cursor = body.next_cursor;
    if (cursor === null) return ids;
  }
  return null;
}

// Cancels what the accounts left open and counts what stays. Done only when every list answered.
function cancelAll() {
  let complete = true;
  let left = 0;
  for (const who of C.customers) {
    const found = openOrders(who);
    for (const id of found || [])
      request(C.site, "POST", `/v1/orders/${id}/cancel`, "teardown", {
        who,
        body: { accepted_fee: "none" },
      });
    const after = openOrders(who);
    if (after === null)
      complete = false; // MUT-unlisted
    else left += after.length;
  }
  ordersLeft.add(left);
  if (complete) teardownDone.add(1);
}

export function sweep() {
  cancelAll();
}

export function teardown(data) {
  if (!P) return;
  loadMs.add(Date.now() - data.startedAt);
  cancelAll();
}

export function handleSummary(data) {
  return { "/out/summary.json": JSON.stringify({ metrics: data.metrics }) };
}

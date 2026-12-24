/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { parse } from "yaml";
import { sql } from "drizzle-orm";
import { formatMillimes } from "@fastgo/i18n/format";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runStaffAlerts } from "../alerts/staff-alerts.ts";
import { Db } from "../db/index.ts";
import { runOfferTimeouts } from "../dispatch/offer-timeouts.ts";
import { runWeightSms } from "../dispatch/weight-sms.ts";
import { MemoryFileStore } from "../files/file-store.ts";
import { bundledSpecPath } from "../http/spec.ts";
import { type Env, type Res, ORIGIN, startDelivery } from "./driver-delivery-setup.ts";
import { readyDriver } from "./driver-ready.ts";

// RA9 (R208, BO-08): above the weight tolerance a merchant accepts the new price before the delivery; price and invoice follow.
// Fake names, fake phones.

let env: Env;
let workerDb: Db;
let appDb: Db;
beforeAll(async () => {
  env = await startDelivery({ files: new MemoryFileStore() });
  workerDb = new Db(env.url("fastgo_worker"), 2);
  appDb = new Db(env.url("fastgo_app"), 2);
  await env.q("update core.pricing_settings set weight_per_kg_millimes = 1000");
}, 240_000);
afterAll(async () => {
  await workerDb?.close();
  await appDb?.close();
  await env?.stop();
});

const spec = parse(readFileSync(bundledSpecPath(), "utf8")) as Record<string, any>;
const ajv = new Ajv2020({ strict: false, validateSchema: false });
const deref = (node: any): any =>
  typeof node.$ref === "string"
    ? deref(
        node.$ref
          .split("/")
          .slice(1)
          .reduce((n: any, k: string) => n[k], spec),
      )
    : node;
function inContract(path: string, method: "get" | "post", body: unknown) {
  const validate = ajv.compile({
    ...deref(spec.paths[path][method].responses["200"]).content["application/json"].schema,
    components: spec.components,
  });
  expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
}

type S = { id: string; cookie: string };
type D = { id: string; bearer: string };

const send = (method: "GET" | "POST", s: S, url: string, payload?: unknown): Promise<Res> =>
  env.app.inject({
    method,
    url,
    remoteAddress: "10.99.0.2",
    ...(payload === undefined ? {} : { payload: payload as object }),
    headers: { cookie: `session=${s.cookie}`, origin: ORIGIN, "idempotency-key": randomUUID() },
  }) as unknown as Promise<Res>;
const ok = <T extends Res>(res: T): T => {
  expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
  return res;
};
const reasons = (res: Res) => [
  res.statusCode,
  res.json().error?.fields?.[0]?.name,
  res.json().error?.fields?.[0]?.reason,
];
const rows = async (text: string, values: unknown[] = []) => (await env.q(text, values)).rows;

/** The stored price of a test order: base 7000, no weight line yet (800 g declared, 2 kg included, 1 000 millimes the started kg). */
const line = (kind: string, millimes: number | null) => ({
  kind,
  unit_millimes: millimes,
  count: 1,
  millimes,
});
const lines = (weight: number) => [
  line("base", 7000),
  line("distance", 0),
  line("weight", weight),
  line("options", 0),
  line("packaging", 0),
  line("surcharge", 0),
  line("discount", 0),
  line("vat", null),
  line("stamp", null),
];
const OLD = 7000;
/** 5 000 g: three started kg above the 2 included. */
const HEAVY = 10000;

/** A company, one of its members (signed in) and the stored price of an order of theirs. */
async function priced(order: string, company: string) {
  const zones = (await rows("select id from core.zones order by name")) as { id: string }[];
  await env.q(
    `update core.orders set total_millimes = $2, lines = $3::jsonb, null_lines = '{vat,stamp}', departure_zone_id = $4, arrival_zone_id = $5,
       pickup_slot_start = '2026-11-20T08:00:00Z', pickup_slot_end = '2026-11-20T10:00:00Z' where id = $1`,
    [order, OLD, JSON.stringify(lines(0)), zones[0]!.id, zones[1]!.id],
  );
  return member(company);
}
async function member(company: string) {
  const id = (
    await env.one(
      "insert into core.accounts (kind, role, full_name) values ('customer', 'merchant', 'Commercant Test') returning id",
    )
  ).id as string;
  await env.q(
    "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
    [company, id],
  );
  return env.session(id);
}
/** A merchant order `picked_up` with its parcels `taken`, priced, and its `proposed` delivery mission. */
async function merchantOrder(n = 1, o: Parameters<Env["delivery"]>[1] = {}) {
  const d = await env.driver();
  const m = await env.delivery(d.id, { n, merchant: true, ...o });
  const company = (
    await env.one("select owner_company_id as c from core.orders where id = $1", [m.order])
  ).c as string;
  return { d, company, merchant: await priced(m.order, company), ...m };
}
const weigh = async (parcel: string, weight_g: number, from = "taken") =>
  send("POST", await env.staff("agent"), `/v1/parcels/${parcel}/weight`, { from, weight_g });
const answer = (s: S, order: string, decision: "accept" | "refuse", total_millimes: number) =>
  send("POST", s, `/v1/orders/${order}/weight-price`, { decision, total_millimes });
const read = async (s: S, order: string) => {
  const body = ok(await send("GET", s, `/v1/orders/${order}`)).json();
  inContract("/v1/orders/{id}", "get", body);
  return body;
};
const orderRow = (id: string) =>
  env.one(
    "select status, total_millimes::int as total, lines, null_lines from core.orders where id = $1",
    [id],
  );
const priceRows = (order: string) =>
  rows(
    `select status, total_millimes::int as total, previous_total_millimes::int as previous, base_total_millimes::int as base
       from core.order_weight_prices where order_id = $1 order by seq`,
    [order],
  );
const audits = (order: string) =>
  rows(
    "select action, details from gestion.audit_events where entity = 'order' and entity_id = $1 and action like 'weightPrice%' order by at, action",
    [order],
  );
const activeDelivery = (order: string) =>
  rows(
    "select id, status from core.missions where order_id = $1 and kind = 'delivery' and status in ('proposed','accepted','arrived') and end_reason is null",
    [order],
  );
const queued = async (order: string) =>
  (
    ok(await send("GET", await env.staff("logistics"), "/v1/dispatch/queue?limit=100")).json()
      .items as any[]
  ).some((i) => i.order_id === order);
/** R302: zones, papers and a phone seen at the clock of the test. */
const ready = (driver: string) =>
  readyDriver((text, values) => env.q(text, values), driver, { seen: env.iso() });
const assign = async (order: string, driver: string, via?: "phone") => {
  await ready(driver);
  return send("POST", await env.staff("logistics"), "/v1/dispatch/assignments", {
    order_id: order,
    driver_id: driver,
    ...(via ? { via } : {}),
  });
};
const refuseMission = (d: D, m: string): Promise<Res> =>
  env.app.inject({
    method: "POST",
    url: `/v1/missions/${m}/refuse`,
    remoteAddress: "127.0.0.1",
    payload: { reason: "indisponible" },
    headers: { authorization: `Bearer ${d.bearer}` },
  }) as unknown as Promise<Res>;
const setStatus = async (order: string, parcels: string[], parcel: string, to: string) => {
  for (const id of parcels)
    await env.q("update core.parcels set status = $2 where id = $1", [id, parcel]);
  await env.q("update core.orders set status = $2 where id = $1", [order, to]);
};
const draftNet = async (order: string) =>
  (
    await env.one(
      "select net_millimes::int as net from gestion.invoice_draft_lines where order_id = $1 and kind = 'freight'",
      [order],
    )
  )?.net;
const invoice = (order: string) =>
  env.one(
    "select total_millimes::int as total, due_millimes::int as due from gestion.invoices where source_order_id = $1",
    [order],
  );
/** Accepts the offer, arrives and hands every parcel over with the code. */
async function deliver(d: D, order: string, parcels: string[]) {
  const [mission] = await activeDelivery(order);
  expect((await env.accept(d, mission.id)).statusCode).toBe(200);
  env.clock.now += 30 * 60_000;
  expect((await env.event(d, mission.id, { type: "arrived" })).statusCode).toBe(200);
  for (const p of parcels) {
    await env.setCode(p, "4821");
    ok(await env.proof(d, p, env.proofBody("4821")));
  }
}

describe("R208 RA9 the hold", () => {
  it("R208 RA9: a heavier parcel of a merchant asks a new price, withdraws the offer and keeps the order's price", async () => {
    const { d, order, parcels, mission, merchant } = await merchantOrder();
    env.clock.now += 60_000;
    ok(await weigh(parcels[0]!, 5000));
    expect(await orderRow(order)).toMatchObject({ total: OLD, lines: lines(0) });
    expect(
      await env.one("select status, end_reason from core.missions where id = $1", [mission]),
    ).toEqual({ status: "finished", end_reason: "withdrawn" });
    expect(await priceRows(order)).toEqual([
      { status: "pending", total: HEAVY, previous: OLD, base: OLD },
    ]);
    const body = await read(merchant, order);
    expect(body.total_millimes).toBe(OLD);
    expect(body.weight_price).toMatchObject({
      status: "pending",
      previous_total_millimes: OLD,
      total_millimes: HEAVY,
      answered_at: null,
    });
    expect(await audits(order)).toEqual([
      { action: "weightPriceAsked", details: { before_millimes: OLD, after_millimes: HEAVY } },
    ]);

    // no delivery mission: app, phone, queue
    const other = await env.driver();
    for (const via of [undefined, "phone" as const])
      expect((await assign(order, other.id, via)).statusCode).toBe(409);
    expect(await queued(order)).toBe(false);
    // a proposal that exists all the same cannot be accepted
    const forced = (
      await env.one(
        "insert into core.missions (order_id, driver_id, kind, status, offered_at) values ($1, $2, 'delivery', 'proposed', $3) returning id",
        [order, d.id, env.iso()],
      )
    ).id as string;
    expect(reasons(await env.accept(d, forced))[0]).toBe(409);
    await env.q("delete from core.missions where id = $1", [forced]);

    // the staff screens
    const staff = await env.staff("customer_service");
    const tab = ok(await send("GET", staff, "/v1/parcels?queue=price_answer&limit=100")).json();
    inContract("/v1/parcels", "get", tab);
    expect(tab.items.find((i: any) => i.parcel_id === parcels[0])).toMatchObject({
      next_action: "awaitMerchant",
      deadline_at: null,
    });
    expect(tab.counts.price_answer).toBeGreaterThan(0);
    const parcel = ok(await send("GET", staff, `/v1/parcels/${parcels[0]}`)).json();
    inContract("/v1/parcels/{id}", "get", parcel);
    expect(parcel.weight_price).toMatchObject({ status: "pending", total_millimes: HEAVY });
    const pending = ok(
      await send("GET", merchant, "/v1/orders?weight_price=pending&limit=1"),
    ).json();
    inContract("/v1/orders", "get", pending);
    expect(pending.items.map((i: any) => i.id)).toEqual([order]);

    // after the acceptance the order takes the price and waits in the queue again
    const res = ok(await answer(merchant, order, "accept", HEAVY));
    inContract("/v1/orders/{id}/weight-price", "post", res.json());
    expect(res.json()).toMatchObject({ status: "accepted", total_millimes: HEAVY });
    expect(await orderRow(order)).toEqual({
      status: "picked_up",
      total: HEAVY,
      lines: lines(3000),
      null_lines: ["vat", "stamp"],
    });
    expect((await read(merchant, order)).weight_price).toMatchObject({ status: "accepted" });
    expect(ok(await send("GET", merchant, "/v1/orders?weight_price=pending")).json().items).toEqual(
      [],
    );
    expect(await queued(order)).toBe(true);
    expect((await assign(order, other.id, "phone")).statusCode).toBe(201);
  });

  it("R208 RA9: run_offer_timeouts offers no delivery while the price is open, and offers one without it", async () => {
    const refused = async () => {
      const m = await merchantOrder();
      await env.q("update core.missions set expires_at = $2 where id = $1", [
        m.mission,
        env.iso(3_600_000),
      ]);
      ok(await refuseMission(m.d, m.mission));
      return m;
    };
    const held = await refused();
    const free = await refused();
    ok(await weigh(held.parcels[0]!, 5000));
    await ready((await env.driver()).id);
    await runOfferTimeouts(workerDb, () => new Date(env.iso()));
    expect(await activeDelivery(free.order)).toHaveLength(1);
    expect(await activeDelivery(held.order)).toEqual([]);
  });

  it("R208 RA9: no weighing while a driver is on the delivery: the parcel is with them and their cash follows the total", async () => {
    const { d, order, parcels, mission } = await merchantOrder(2);
    expect((await env.accept(d, mission)).statusCode).toBe(200);
    await env.q("update core.parcels set status = 'delivery_failed', attempts = 1 where id = $1", [
      parcels[0],
    ]);
    expect(reasons(await weigh(parcels[0]!, 5000, "delivery_failed"))).toEqual([
      409,
      "from",
      "deliveryRunning",
    ]);
    expect(await activeDelivery(order)).toEqual([{ id: mission, status: "accepted" }]);
    expect(await priceRows(order)).toEqual([]);
  });

  it("R208 RA9: inside the tolerance, or above it at the same price, holds nothing", async () => {
    const { order, parcels, mission, merchant } = await merchantOrder();
    ok(await weigh(parcels[0]!, 1300)); // the tolerance itself
    ok(await weigh(parcels[0]!, 1800)); // above, still in the included weight
    expect(await priceRows(order)).toEqual([]);
    expect(await activeDelivery(order)).toEqual([{ id: mission, status: "proposed" }]);
    expect((await read(merchant, order)).weight_price).toBeNull();
  });

  it("R208 RA9: a private customer is only told: no row, no hold, the price unchanged", async () => {
    const d = await env.driver();
    const { order, parcels, mission } = await env.delivery(d.id, { n: 1 });
    const owner = (await env.one("select created_by as id from core.orders where id = $1", [order]))
      .id as string;
    const customer = await env.session(owner);
    await env.q(
      "update core.orders set total_millimes = $2, lines = $3::jsonb, null_lines = '{vat,stamp}', arrival_zone_id = (select id from core.zones limit 1), pickup_slot_start = '2026-11-20T08:00:00Z', pickup_slot_end = '2026-11-20T10:00:00Z' where id = $1",
      [order, OLD, JSON.stringify(lines(0))],
    );
    ok(await weigh(parcels[0]!, 5000));
    expect(await priceRows(order)).toEqual([]);
    expect((await orderRow(order)).total).toBe(OLD);
    expect(await activeDelivery(order)).toEqual([{ id: mission, status: "proposed" }]);
    expect(reasons(await answer(customer, order, "accept", HEAVY))[0]).toBe(403);
  });
});

describe("R208 RA9 the list", () => {
  it("R208 RA9: weight_price=pending pages with its cursor", async () => {
    const first = await merchantOrder();
    const second = await merchantOrder();
    ok(await weigh(first.parcels[0]!, 5000));
    ok(await weigh(second.parcels[0]!, 5000));
    const staff = await env.staff("agent");
    const all = ok(await send("GET", staff, "/v1/orders?weight_price=pending&limit=100")).json();
    const paged: string[] = [];
    let cursor = "";
    do {
      const page = ok(
        await send("GET", staff, `/v1/orders?weight_price=pending&limit=1${cursor}`),
      ).json();
      paged.push(...page.items.map((i: any) => i.id));
      cursor = page.next_cursor ? `&cursor=${page.next_cursor}` : "";
    } while (cursor);
    expect(paged).toEqual(all.items.map((i: any) => i.id));
    expect(paged).toEqual(expect.arrayContaining([first.order, second.order]));
  });
});

describe("R208 RA9 the answer", () => {
  it("R208 RA9: the same answer twice writes nothing; a wrong total is refused; a refused price can still be accepted", async () => {
    const { order, parcels, merchant } = await merchantOrder();
    ok(await weigh(parcels[0]!, 5000));
    expect(reasons(await answer(merchant, order, "accept", HEAVY + 1))).toEqual([
      422,
      "total_millimes",
      "quoteChanged",
    ]);
    const refused = ok(await answer(merchant, order, "refuse", HEAVY)).json();
    env.clock.now += 1000;
    expect(ok(await answer(merchant, order, "refuse", HEAVY)).json()).toEqual(refused);
    expect((await audits(order)).map((a: any) => a.action)).toEqual([
      "weightPriceAsked",
      "weightPriceRefused",
    ]);
    const tab = ok(
      await send("GET", await env.staff("logistics"), "/v1/parcels?queue=price_answer&limit=100"),
    ).json();
    expect(tab.items.find((i: any) => i.parcel_id === parcels[0]).next_action).toBe("decideReturn");
    const accepted = ok(await answer(merchant, order, "accept", HEAVY)).json();
    env.clock.now += 1000;
    expect(ok(await answer(merchant, order, "accept", HEAVY)).json()).toEqual(accepted);
    expect(await audits(order)).toHaveLength(3);
    expect(reasons(await answer(merchant, order, "refuse", HEAVY))).toEqual([
      409,
      "decision",
      "notWaiting",
    ]);
  });

  it("R208 RA9: a weighing after the merchant read, a correction down, a correction inside the tolerance, and a second rise", async () => {
    const { order, parcels, merchant } = await merchantOrder();
    ok(await weigh(parcels[0]!, 5000));
    ok(await weigh(parcels[0]!, 6000));
    expect(reasons(await answer(merchant, order, "accept", HEAVY))).toEqual([
      422,
      "total_millimes",
      "quoteChanged",
    ]);
    ok(await answer(merchant, order, "accept", 11000));
    // lowered at once, nobody is asked
    ok(await weigh(parcels[0]!, 4000));
    expect(await orderRow(order)).toMatchObject({ total: 9000, lines: lines(2000) });
    expect((await read(merchant, order)).weight_price).toBeNull();
    expect(reasons(await answer(merchant, order, "accept", 11000))[2]).toBe("notWaiting");
    // inside the tolerance: exactly the original lines and total
    ok(await weigh(parcels[0]!, 900));
    expect(await orderRow(order)).toEqual({
      status: "picked_up",
      total: OLD,
      lines: lines(0),
      null_lines: ["vat", "stamp"],
    });
    expect(
      (await audits(order)).map((a: any) => a.action).filter((a: string) => a.endsWith("Lowered")),
    ).toHaveLength(2);
    // a second rise asks again, from the same base
    ok(await weigh(parcels[0]!, 5000));
    expect((await priceRows(order)).at(-1)).toEqual({
      status: "pending",
      total: HEAVY,
      previous: OLD,
      base: OLD,
    });
    // corrected while pending: the hold goes
    expect(await queued(order)).toBe(false);
    ok(await weigh(parcels[0]!, 800));
    expect((await priceRows(order)).map((r: any) => r.status)).not.toContain("pending");
    expect((await orderRow(order)).total).toBe(OLD);
    expect((await read(merchant, order)).weight_price).toBeNull();
    expect(await queued(order)).toBe(true);
  });

  it("R208 RA9: two parcels, the heavy one refused and sent back: the other is delivered at the old price", async () => {
    const { order, parcels, merchant } = await merchantOrder(2);
    ok(await weigh(parcels[0]!, 5000));
    ok(await answer(merchant, order, "refuse", HEAVY));
    expect(await queued(order)).toBe(false);
    await env.q("update core.parcels set status = 'returning' where id = $1", [parcels[0]]);
    expect(await queued(order)).toBe(true);
    expect((await read(merchant, order)).weight_price).toBeNull();
    expect(reasons(await answer(merchant, order, "accept", HEAVY))[2]).toBe("notWaiting");
    expect((await orderRow(order)).total).toBe(OLD);
  });

  it("R208 RA9: a refused weight that went back never returns in the price of another parcel", async () => {
    const { order, parcels, merchant } = await merchantOrder(2);
    ok(await weigh(parcels[0]!, 5000));
    ok(await answer(merchant, order, "refuse", HEAVY));
    await env.q("update core.parcels set status = 'returning' where id = $1", [parcels[0]]);
    ok(await weigh(parcels[1]!, 4000));
    // the second parcel's two kilograms only
    expect((await read(merchant, order)).weight_price).toMatchObject({
      status: "pending",
      previous_total_millimes: OLD,
      total_millimes: 9000,
    });
    ok(await answer(merchant, order, "accept", 9000));
    expect((await orderRow(order)).total).toBe(9000);
  });

  it("R208 RA9: a second rise asks about the new weight only: refused and sent back, the accepted parcel leaves at the accepted price", async () => {
    const { order, parcels, merchant } = await merchantOrder(2);
    ok(await weigh(parcels[0]!, 5000));
    ok(await answer(merchant, order, "accept", HEAVY));
    ok(await weigh(parcels[1]!, 4000));
    expect(await queued(order)).toBe(false);
    ok(await answer(merchant, order, "refuse", 12000));
    await env.q("update core.parcels set status = 'returning' where id = $1", [parcels[1]]);
    expect(await queued(order)).toBe(true);
    expect((await orderRow(order)).total).toBe(HEAVY);
    expect((await read(merchant, order)).weight_price).toMatchObject({
      status: "accepted",
      total_millimes: HEAVY,
    });
  });

  for (const refusal of [true, false])
    it(`R208 RA9: a correction down never brings in the weight of another parcel (${refusal ? "refused" : "unanswered"})`, async () => {
      for (const second of [4000, 5000]) {
        const { order, parcels, merchant } = await merchantOrder(2);
        ok(await weigh(parcels[0]!, 5000));
        ok(await answer(merchant, order, "accept", HEAVY));
        ok(await weigh(parcels[1]!, second));
        const extra = second === 4000 ? 2000 : 3000;
        if (refusal) ok(await answer(merchant, order, "refuse", HEAVY + extra));
        ok(await weigh(parcels[0]!, 900));
        expect(await orderRow(order)).toMatchObject({ total: OLD, lines: lines(0) });
        expect((await read(merchant, order)).weight_price).toMatchObject({
          status: "pending",
          previous_total_millimes: OLD,
          total_millimes: OLD + extra,
        });
        expect(await queued(order)).toBe(false);
      }
    });

  it("R208 RA9: a correction down holds when the other parcel is refused and goes back: the draft bills the light weight", async () => {
    const { order, parcels, merchant } = await merchantOrder(2);
    ok(await weigh(parcels[0]!, 5000));
    ok(await answer(merchant, order, "accept", HEAVY));
    ok(await weigh(parcels[1]!, 7000));
    ok(await weigh(parcels[0]!, 900));
    ok(await answer(merchant, order, "refuse", 12000));
    await env.q("update core.parcels set status = 'returning' where id = $1", [parcels[1]]);
    expect(await queued(order)).toBe(true);
    expect((await orderRow(order)).total).toBe(OLD);
  });

  for (const [refusal, to] of [
    [true, "returning"],
    [false, "lost"],
  ] as const)
    it(`R208 RA9: two heavy parcels, one ${to}: the other is asked at its own price`, async () => {
      const { order, parcels, merchant } = await merchantOrder(2);
      ok(await weigh(parcels[0]!, 5000));
      ok(await weigh(parcels[1]!, 4000));
      if (refusal) ok(await answer(merchant, order, "refuse", 12000));
      await env.q("update core.parcels set status = $2 where id = $1", [parcels[0], to]);
      expect((await read(merchant, order)).weight_price).toMatchObject({
        status: "pending",
        total_millimes: 9000,
      });
      expect(await queued(order)).toBe(false);
      ok(await answer(merchant, order, "accept", 9000));
      expect((await orderRow(order)).total).toBe(9000);
      expect(await queued(order)).toBe(true);
      if (to === "lost") {
        // found again: its weight was never accepted
        await env.q("update core.parcels set status = 'at_depot' where id = $1", [parcels[0]]);
        expect((await read(merchant, order)).weight_price).toMatchObject({
          status: "pending",
          previous_total_millimes: 9000,
          total_millimes: 12000,
        });
      }
    });

  for (const accepted of [false, true])
    it(`R208 RA9 DR10: a heavy parcel found while the other is ${accepted ? "with a driver: accepted once they are back" : "offered: the offer is withdrawn once"}`, async () => {
      const { d, order, parcels, merchant } = await merchantOrder(2);
      ok(await weigh(parcels[0]!, 5000));
      await env.q("update core.parcels set status = 'lost' where id = $1", [parcels[0]]);
      expect((await assign(order, d.id)).statusCode).toBe(201);
      const [m] = await activeDelivery(order);
      if (accepted) expect((await env.accept(d, m.id)).statusCode).toBe(200);
      ok(
        await send("POST", await env.staff("operations"), `/v1/parcels/${parcels[0]}/found`, {
          from: "lost",
        }),
      );
      const ends = await rows(
        "select from_status as f from core.status_events where subject_id = $1 and to_status = 'finished'",
        [m.id],
      );
      expect(ends).toEqual(accepted ? [] : [{ f: "proposed" }]);
      if (!accepted) return;
      expect(reasons(await answer(merchant, order, "accept", HEAVY))).toEqual([
        409,
        "decision",
        "deliveryRunning",
      ]);
      expect((await orderRow(order)).total).toBe(OLD);
      ok(await answer(merchant, order, "refuse", HEAVY));
      await env.q("update core.missions set status = 'finished' where id = $1", [m.id]);
      ok(await answer(merchant, order, "accept", HEAVY));
      expect((await orderRow(order)).total).toBe(HEAVY);
    });

  it("R208 RA9: a light parcel leaving does not ask a refused price again", async () => {
    const { order, parcels, merchant } = await merchantOrder(2);
    ok(await weigh(parcels[0]!, 5000));
    ok(await answer(merchant, order, "refuse", HEAVY));
    const step = async (p: string) =>
      ok(await send("GET", await env.staff("agent"), `/v1/parcels/${p}`)).json().next_action;
    await env.q("update core.parcels set status = 'at_depot' where order_id = $1", [order]);
    // staff decide about the heavy one; the other only waits
    expect(await step(parcels[0]!)).toBe("decideReturn");
    expect(await step(parcels[1]!)).toBe("awaitMerchant");
    await env.q("update core.parcels set status = 'returning' where id = $1", [parcels[1]]);
    expect((await read(merchant, order)).weight_price.status).toBe("refused");
    expect(await priceRows(order)).toHaveLength(1);
  });

  it("R208 RA9: corrected down after an acceptance, then up again: asked again", async () => {
    const { order, parcels, merchant } = await merchantOrder();
    ok(await weigh(parcels[0]!, 6000));
    ok(await answer(merchant, order, "accept", 11000));
    ok(await weigh(parcels[0]!, 4000));
    ok(await weigh(parcels[0]!, 5000));
    expect((await read(merchant, order)).weight_price).toMatchObject({
      status: "pending",
      previous_total_millimes: 9000,
      total_millimes: HEAVY,
    });
    expect((await orderRow(order)).total).toBe(9000);
  });

  it("R208 RA9 RV-19 RV-21: only a current member of the owning company answers; the app login writes nothing", async () => {
    const { order, parcels, merchant, company } = await merchantOrder();
    ok(await weigh(parcels[0]!, 5000));
    const stranger = await merchantOrder();
    expect(reasons(await answer(stranger.merchant, order, "accept", HEAVY))[0]).toBe(404);
    expect(reasons(await answer(await env.staff("admin"), order, "accept", HEAVY))[0]).toBe(403);
    const gone = await member(company);
    await env.q("update core.company_members set removed_at = now() where account_id = $1", [
      gone.id,
    ]);
    // the session layer refuses them first; the definer too, for a session that survived
    const former = await env.session(gone.id);
    expect([401, 404]).toContain((await answer(former, order, "accept", HEAVY)).statusCode);
    // a session that claims merchant for an account whose stored role is another one
    await env.q("update core.accounts set role = 'individual' where id = $1", [merchant.id]);
    expect([401, 403, 404]).toContain((await answer(merchant, order, "accept", HEAVY)).statusCode);
    await env.q("update core.accounts set role = 'merchant' where id = $1", [merchant.id]);

    const as = (id: string, role: string, text: ReturnType<typeof sql>) =>
      appDb.withActor({ accountId: id, userId: id, role } as any, (tx) => tx.execute(text));
    const fails = async (p: Promise<unknown>, code: string) => {
      const e = await p.then(
        () => null,
        (x: any) => x,
      );
      expect(e?.cause?.code ?? e?.code).toBe(code);
    };
    for (const text of [
      sql`update core.order_weight_prices set status = 'accepted' where order_id = ${order}::uuid`,
      sql`delete from core.order_weight_prices where order_id = ${order}::uuid`,
      sql`insert into core.order_weight_prices (order_id) values (${order}::uuid)`,
    ])
      await fails(as(merchant.id, "merchant", text), "42501");
    const price = (parcel: string, extra: number) =>
      sql`select core.price_parcel_weight(${parcel}::uuid, ${extra}::bigint, now())`;
    await fails(as(merchant.id, "merchant", price(parcels[0]!, 0)), "P0002"); // no order for this mode
    const agent = await env.staff("agent");
    // an extra for a parcel nobody found heavier, and one below zero
    await fails(as(agent.id, "agent", price(stranger.parcels[0]!, 3000)), "22023");
    await fails(as(agent.id, "agent", price(parcels[0]!, -1)), "22023");
    await fails(as(merchant.id, "merchant", sql`select * from core.parcel_weight_prices`), "42501");
    expect((await orderRow(order)).total).toBe(OLD);
    expect((await orderRow(stranger.order)).total).toBe(OLD);
    await fails(
      as(
        gone.id,
        "merchant",
        sql`select core.answer_weight_price(${order}::uuid, 'accept', ${HEAVY}::bigint, now())`,
      ),
      "P0002",
    );
    // a driver reads no price
    const driver = await env.driver();
    expect(
      (await as(driver.id, "driver", sql`select * from core.order_weight_prices`)).rows,
    ).toEqual([]);
  });

  it("R208 RA9: a weighing and an answer at the same time end consistent", async () => {
    for (let i = 0; i < 5; i++) {
      const { order, parcels, merchant } = await merchantOrder();
      ok(await weigh(parcels[0]!, 5000));
      const [w, a] = await Promise.all([
        weigh(parcels[0]!, 6000),
        answer(merchant, order, "accept", HEAVY),
      ]);
      ok(w);
      expect([200, 422]).toContain(a.statusCode);
      const last = (await priceRows(order)).at(-1)!;
      expect(last).toMatchObject({ status: "pending", total: 11000 });
      expect((await orderRow(order)).total).toBe(a.statusCode === 200 ? HEAVY : OLD);
    }
  });

  it("R208 RA9: the announced fees do not move at an acceptance", async () => {
    const { order, parcels, merchant } = await merchantOrder();
    const fees = () =>
      env.one(
        "select retry_fee_millimes, return_fee_millimes, travel_fee_millimes from core.orders where id = $1",
        [order],
      );
    const before = await fees();
    ok(await weigh(parcels[0]!, 5000));
    ok(await answer(merchant, order, "accept", HEAVY));
    expect(await fees()).toEqual(before);
  });
});

describe("R208 RA9 the invoice", () => {
  it("R208 RA9: a cash order delivered after the acceptance is invoiced at the new total", async () => {
    const { d, order, parcels, merchant } = await merchantOrder();
    await env.q("update core.orders set payment_mode = 'cashDelivery' where id = $1", [order]);
    ok(await weigh(parcels[0]!, 5000));
    ok(await answer(merchant, order, "accept", HEAVY));
    expect((await assign(order, d.id, "phone")).statusCode).toBe(201);
    const [m] = await activeDelivery(order);
    env.clock.now += 30 * 60_000;
    expect((await env.event(d, m.id, { type: "arrived" })).statusCode).toBe(200);
    await env.setCode(parcels[0]!, "4821");
    ok(await env.proof(d, parcels[0]!, env.proofBody("4821")));
    expect(await invoice(order)).toEqual({ total: HEAVY, due: 0 });
  });

  for (const [corrected, total, due] of [
    [900, OLD, 0],
    [5000, HEAVY, HEAVY - OLD],
  ] as const)
    it(`R208 RA9: cash taken at pickup, accepted, then corrected to ${corrected} g: the invoice follows the last weight`, async () => {
      const d = await env.driver();
      const m = await env.delivery(d.id, {
        n: 1,
        merchant: true,
        orderStatus: "assigned",
        parcelStatus: "to_collect",
        missionStatus: "arrived",
      });
      await env.q("update core.missions set kind = 'pickup' where id = $1", [m.mission]);
      const company = (
        await env.one("select owner_company_id as c from core.orders where id = $1", [m.order])
      ).c as string;
      const merchant = await priced(m.order, company);
      await env.q("update core.orders set payment_mode = 'cashPickup' where id = $1", [m.order]);
      const { barcode } = await env.one("select barcode from core.parcels where id = $1", [
        m.parcels[0],
      ]);
      ok(await env.event(d, m.mission, { type: "pickedUp", parcels: [barcode] }));
      ok(await weigh(m.parcels[0]!, 5000));
      ok(await answer(merchant, m.order, "accept", HEAVY));
      // corrected down: back to what was collected, never under it, and the rise is asked again
      ok(await weigh(m.parcels[0]!, 900));
      expect((await orderRow(m.order)).total).toBe(OLD);
      if (corrected === 900) {
        expect(
          await rows(
            "select 1 from core.order_weight_prices where order_id = $1 and status in ('pending', 'refused')",
            [m.order],
          ),
        ).toEqual([]);
      } else {
        ok(await weigh(m.parcels[0]!, 5000));
        expect((await orderRow(m.order)).total).toBe(OLD);
        ok(await answer(merchant, m.order, "accept", HEAVY));
      }
      expect((await assign(m.order, d.id, "phone")).statusCode).toBe(201);
      const [del] = await activeDelivery(m.order);
      env.clock.now += 30 * 60_000;
      expect((await env.event(d, del.id, { type: "arrived" })).statusCode).toBe(200);
      await env.setCode(m.parcels[0]!, "4821");
      ok(await env.proof(d, m.parcels[0]!, env.proofBody("4821")));
      expect(await invoice(m.order)).toEqual({ total, due });
    });

  it("R208 RA9 R803: the total never goes under the freight collected at a first delivery", async () => {
    const { d, order, parcels, merchant } = await merchantOrder(2);
    await env.q("update core.orders set payment_mode = 'cashDelivery' where id = $1", [order]);
    ok(await weigh(parcels[0]!, 5000));
    ok(await answer(merchant, order, "accept", HEAVY));
    expect((await assign(order, d.id, "phone")).statusCode).toBe(201);
    const [m] = await activeDelivery(order);
    env.clock.now += 30 * 60_000;
    expect((await env.event(d, m.id, { type: "arrived" })).statusCode).toBe(200);
    await env.setCode(parcels[1]!, "4821");
    ok(await env.proof(d, parcels[1]!, env.proofBody("4821")));
    // the other parcel failed and comes back
    const entry = {
      parcel_id: parcels[0]!,
      reason_code: "recipientAbsent",
      photo_id: await env.photo(d.id, m.id),
      offline_failed_attempts: 0,
    };
    ok(await env.event(d, m.id, { type: "deliveryFailed", parcels: [entry] }));
    expect(
      await rows(
        "select collected_millimes::int as c from gestion.cash_entries where order_id = $1 and kind = 'freight'",
        [order],
      ),
    ).toEqual([{ c: HEAVY }]);
    await env.q("update core.parcels set status = 'at_depot' where id = $1", [parcels[0]]);
    ok(await weigh(parcels[0]!, 900, "at_depot"));
    expect((await orderRow(order)).total).toBe(HEAVY);
    // heavier again, at a price already covered: nothing to ask
    ok(await weigh(parcels[0]!, 4000, "at_depot"));
    expect((await orderRow(order)).total).toBe(HEAVY);
    expect((await read(merchant, order)).weight_price?.status).not.toBe("pending");
    // above it: asked
    ok(await weigh(parcels[0]!, 6000, "at_depot"));
    expect((await read(merchant, order)).weight_price).toMatchObject({
      status: "pending",
      previous_total_millimes: HEAVY,
      total_millimes: 11000,
    });
  });

  /** A first delivery paid in cash (HEAVY when weighed), one parcel handed over, the other failed and back at the depot. */
  async function paidThenOneFailed(weighed: boolean) {
    const m = await merchantOrder(2);
    const { d, order, parcels, merchant } = m;
    await env.q("update core.orders set payment_mode = 'cashDelivery' where id = $1", [order]);
    if (weighed) {
      // the weighing withdraws the offer
      ok(await weigh(parcels[0]!, 5000));
      ok(await answer(merchant, order, "accept", HEAVY));
      expect((await assign(order, d.id, "phone")).statusCode).toBe(201);
    } else expect((await env.accept(d, m.mission)).statusCode).toBe(200);
    const [mission] = await activeDelivery(order);
    env.clock.now += 30 * 60_000;
    expect((await env.event(d, mission.id, { type: "arrived" })).statusCode).toBe(200);
    await env.setCode(parcels[1]!, "4821");
    ok(await env.proof(d, parcels[1]!, env.proofBody("4821")));
    const entry = {
      parcel_id: parcels[0]!,
      reason_code: "recipientAbsent",
      photo_id: await env.photo(d.id, mission.id),
      offline_failed_attempts: 0,
    };
    ok(await env.event(d, mission.id, { type: "deliveryFailed", parcels: [entry] }));
    await env.q("update core.parcels set status = 'at_depot' where id = $1", [parcels[0]]);
    return { ...m, mission: mission.id as string };
  }
  const enterCash = (d: D, mission: string, collected_millimes: number): Promise<Res> =>
    env.app.inject({
      method: "POST",
      url: `/v1/missions/${mission}/cash`,
      remoteAddress: "127.0.0.1",
      payload: { collected_millimes, reason: "paidLess" },
      headers: { authorization: `Bearer ${d.bearer}`, "idempotency-key": randomUUID() },
    }) as unknown as Promise<Res>;

  it("R208 RA9 R803: the driver enters less cash than the freight that covered a higher weight: it is asked at once", async () => {
    const { d, order, parcels, merchant, mission } = await paidThenOneFailed(true);
    ok(await weigh(parcels[0]!, 900, "at_depot"));
    ok(await weigh(parcels[0]!, 4000, "at_depot"));
    expect((await orderRow(order)).total).toBe(HEAVY);
    expect((await read(merchant, order)).weight_price?.status).not.toBe("pending");
    ok(await enterCash(d, mission, OLD));
    expect((await orderRow(order)).total).toBe(OLD);
    expect((await read(merchant, order)).weight_price).toMatchObject({
      status: "pending",
      previous_total_millimes: OLD,
      total_millimes: 9000,
    });
  });

  it("R208 RA9: the cash entry of an order with no measured price changes nothing", async () => {
    const { d, order, mission } = await paidThenOneFailed(false);
    const before = await orderRow(order);
    ok(await enterCash(d, mission, 1000));
    expect(await orderRow(order)).toEqual(before);
    expect(await priceRows(order)).toEqual([]);
    expect(await audits(order)).toEqual([]);
  });

  it("R208 RA9: the monthly draft of an account order carries the new freight after the acceptance", async () => {
    const { d, order, parcels, merchant } = await merchantOrder();
    ok(await weigh(parcels[0]!, 5000));
    ok(await answer(merchant, order, "accept", HEAVY));
    expect((await assign(order, d.id)).statusCode).toBe(201);
    await deliver(d, order, parcels);
    expect(await draftNet(order)).toBe(HEAVY);
  });

  for (const refusal of [true, false])
    it(`R208 RA9: a ${refusal ? "refused" : "unanswered"} price then a return invoices the old freight`, async () => {
      const account = await merchantOrder();
      const cash = await merchantOrder();
      await env.q("update core.orders set payment_mode = 'cashDelivery' where id = $1", [
        cash.order,
      ]);
      for (const m of [account, cash]) {
        ok(await weigh(m.parcels[0]!, 5000));
        if (refusal) ok(await answer(m.merchant, m.order, "refuse", HEAVY));
        await setStatus(m.order, m.parcels, "returned", "returned");
        expect((await orderRow(m.order)).total).toBe(OLD);
        expect((await read(m.merchant, m.order)).weight_price).toBeNull();
      }
      expect(await draftNet(account.order)).toBe(OLD);
      expect((await invoice(cash.order)).total).toBe(OLD);
    });
});

describe("R208 RA9 the SMS", () => {
  it("R208 RA9: a pending price is named in the text; without one the text of before", async () => {
    await env.q("delete from core.outbox where topic = 'sms.weight'");
    const merchantSide = await merchantOrder();
    const free = await merchantOrder();
    ok(await weigh(merchantSide.parcels[0]!, 5000));
    ok(await weigh(free.parcels[0]!, 1800));
    const sent: string[] = [];
    await runWeightSms(workerDb, {
      send: async (_p: string, text: string) => void sent.push(text),
    } as any);
    expect(sent).toHaveLength(2);
    expect(sent.filter((t) => t.includes(formatMillimes(HEAVY, "fr")))).toHaveLength(1);
    expect(sent.filter((t) => t.includes("avant la facture"))).toHaveLength(1);
  });
});

describe("R208 BO-01 the alert of a price that holds a delivery", () => {
  const HOUR = 3_600_000;
  const pass = (at: number = env.clock.now) => runStaffAlerts(workerDb, () => new Date(at));
  /** The `weightPriceWaiting` alerts of an order, oldest first: the question, why, and when the server closed it. */
  const alerts = async (order: string) =>
    (
      await rows(
        `select rule, recipient_role as role, dedupe_key as key, handled_at, handled_by from gestion.staff_alerts
          where kind = 'weightPriceWaiting' and entity = 'order' and entity_id = $1 order by created_at, id`,
        [order],
      )
    ).map((a: any) => ({ ...a, handled_at: a.handled_at === null ? null : +a.handled_at }));
  const questions = async (order: string) =>
    (
      await rows("select id from core.order_weight_prices where order_id = $1 order by seq", [
        order,
      ])
    ).map((r: any) => r.id as string);
  const alert = (question: string, why: "refused" | "silent", closed: number | null = null) => ({
    rule: "R208",
    role: "agent",
    key: `R208:${question}:${why}`,
    handled_at: closed,
    handled_by: null,
  });

  it("R208 BO-01: a refused price alerts the agents once; a corrected lower weight closes it; a new refusal alerts again", async () => {
    const { order, parcels, merchant } = await merchantOrder();
    ok(await weigh(parcels[0]!, 5000));
    await pass();
    expect(await alerts(order)).toEqual([]);
    ok(await answer(merchant, order, "refuse", HEAVY));
    await pass();
    await pass(env.clock.now + 48 * HOUR);
    const [first] = await questions(order);
    expect(await alerts(order)).toEqual([alert(first!, "refused")]);
    ok(await weigh(parcels[0]!, 900));
    env.clock.now += HOUR;
    await pass();
    const closed = env.clock.now;
    expect(await alerts(order)).toEqual([alert(first!, "refused", closed)]);
    ok(await weigh(parcels[0]!, 5000));
    ok(await answer(merchant, order, "refuse", HEAVY));
    env.clock.now += HOUR;
    await pass();
    const second = (await questions(order)).at(-1)!;
    expect(await alerts(order)).toEqual([
      alert(first!, "refused", closed),
      alert(second, "refused"),
    ]);
  });

  it("R208 BO-01: an unanswered price alerts only after 24 hours, once; an acceptance closes it", async () => {
    const { order, parcels, merchant } = await merchantOrder();
    ok(await weigh(parcels[0]!, 5000));
    const asked = env.clock.now;
    await pass(asked + 24 * HOUR - 60_000);
    expect(await alerts(order)).toEqual([]);
    await pass(asked + 24 * HOUR);
    await pass(asked + 25 * HOUR);
    const [question] = await questions(order);
    expect(await alerts(order)).toEqual([alert(question!, "silent")]);
    ok(await answer(merchant, order, "accept", HEAVY));
    await pass(asked + 26 * HOUR);
    expect(await alerts(order)).toEqual([alert(question!, "silent", asked + 26 * HOUR)]);
  });

  it("R208 BO-01: a late refusal closes the silence and alerts as a refusal; the order over closes it", async () => {
    const { order, parcels, merchant } = await merchantOrder();
    ok(await weigh(parcels[0]!, 5000));
    const asked = env.clock.now;
    await pass(asked + 24 * HOUR);
    ok(await answer(merchant, order, "refuse", HEAVY));
    await pass(asked + 25 * HOUR);
    const [question] = await questions(order);
    const silent = alert(question!, "silent", asked + 25 * HOUR);
    expect(await alerts(order)).toEqual([silent, alert(question!, "refused")]);
    await setStatus(order, parcels, "returned", "returned");
    await pass(asked + 26 * HOUR);
    expect(await alerts(order)).toEqual([silent, alert(question!, "refused", asked + 26 * HOUR)]);
  });
});

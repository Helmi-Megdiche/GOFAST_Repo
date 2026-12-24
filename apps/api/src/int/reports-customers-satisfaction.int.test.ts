import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { bundledSpecPath } from "../http/spec.ts";
import { account, asApp, codeOf } from "./cash-seed.ts";
import { ORIGIN, startDelivery, type Env } from "./driver-delivery-setup.ts";
import { at, missionSeed } from "./mission-seed.ts";

// XB4 (BO-17, DR32, DR02, T31): the customers and satisfaction reports, the ratings of the drivers report and the report PDF, over HTTP and at
// the database level, and their agreement with the orders report, A11 and A13. The clock is fixed and every figure is worked out by hand in the
// comments of the seed. Tunis is UTC+1 all year. Fake names and phones.

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const spec = parse(readFileSync(bundledSpecPath(), "utf8")) as Json;
const ajv = new Ajv2020({ strict: false, validateSchema: false, validateFormats: false });
const contract = (name: string) =>
  ajv.compile({
    ...spec.paths[`/v1/reports/${name}`].get.responses["200"].content["application/json"].schema,
    components: spec.components,
  });
const schemas: Record<string, ReturnType<typeof contract>> = {
  customers: contract("customers"),
  satisfaction: contract("satisfaction"),
  drivers: contract("drivers"),
};

const ms = (iso: string) => Date.parse(iso);
/** Noon in Tunis on 15 December: the 30 days of A11 and A13 start on 15 and 16 November. */
const NOW = ms("2026-12-15T11:00:00.000Z");
const PERIOD = ["2026-12-01", "2026-12-15"] as const;
const DAYS_30 = ["2026-11-16", "2026-12-15"] as const;

let h: Env;
type Staff = { id: string; cookie: string };
const staff: Record<string, Staff> = {};
type Driver = { id: string };
let amine: Driver;
let bilel: Driver;
let chokri: Driver;
let company = "";
let amel = "";
let zied = "";
let closed = "";
const seed = missionSeed(() => h);

let ips = 0;
const get = async (url: string, role = "management") => {
  ips += 1;
  const r = await h.app.inject({
    method: "GET",
    url,
    remoteAddress: `10.147.${Math.floor(ips / 250)}.${ips % 250}`,
    headers: { cookie: `session=${staff[role]!.cookie}`, origin: ORIGIN },
  });
  return { status: r.statusCode, headers: r.headers, body: r.json() as Json };
};
const report = async (name: string, from: string, to: string, role = "management") => {
  const r = await get(`/v1/reports/${name}?from=${from}&to=${to}`, role);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const matches = schemas[name];
  if (matches) {
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(matches(r.body), JSON.stringify(matches.errors)).toBe(true);
  }
  return r.body;
};

// ---- customers -----------------------------------------------------------------------------------------------------------------------------

let sequence = 0;
type Owner = { column: "owner_account_id" | "owner_company_id"; id: string; creator: string };

async function person(name: string): Promise<Owner> {
  sequence += 1;
  const id = (
    await h.one(
      `insert into core.accounts (kind, role, full_name, phone_e164) values ('customer', 'individual', $1, $2) returning id`,
      [name, `+2162277${String(1000 + sequence)}`],
    )
  ).id as string;
  return { column: "owner_account_id", id, creator: id };
}

async function merchant(name: string): Promise<Owner> {
  const creator = await account(h.testDb, "merchant");
  const id = (
    await h.one(`insert into core.companies (legal_name) values ($1) returning id`, [name])
  ).id as string;
  return { column: "owner_company_id", id, creator };
}

/** An order created at `createdAt`, in a state, of `total` millimes. */
async function ordered(owner: Owner, createdAt: string, status: string, total: number) {
  sequence += 1;
  const address = (
    await h.one(
      `insert into core.addresses (${owner.column}, line) values ($1, 'Rue Test') returning id`,
      [owner.id],
    )
  ).id as string;
  const recipient = (
    await h.one(
      `insert into core.recipients (${owner.column}, name, phone_e164) values ($1, 'Destinataire Test', '+21620000099') returning id`,
      [owner.id],
    )
  ).id as string;
  await h.q(
    `insert into core.orders (tracking_number, ${owner.column}, created_by, service, payment_mode, freight_payer, total_millimes,
                              pickup_address_id, recipient_id, status, created_at, sender_name)
     values ($1, $2, $3, 'standard', 'cashPickup', 'sender', $4, $5, $6, $7, $8, 'Expediteur Test')`,
    [
      `FG-C${String(sequence).padStart(3, "0")}-0000`,
      owner.id,
      owner.creator,
      total,
      address,
      recipient,
      status,
      createdAt,
    ],
  );
}

async function seedCustomers() {
  // 30 days to 15 December, in millimes. Revenue = the orders not canceled.
  //   Boutique Test: delivered 10000, returned 7000, canceled 5000, received 3000 -> 4 orders, 1 canceled, 1 returned, 20000
  //   Amel: delivered 8500, returned 4500                                        -> 2 orders, 0 canceled, 1 returned, 13000
  //   Zied: canceled 9000                                                        -> 1 order,  1 canceled, 0 returned, 0
  //   closed account: delivered 6000                                             -> 1 order,  0 canceled, 0 returned, 6000
  //   total: 4 customers, 8 orders, 2 canceled, 2 returned, 39000
  const boutique = await merchant("Boutique Test");
  const a = await person("Amel Test");
  const z = await person("Zied Test");
  const c = await person("Compte Ferme");
  [company, amel, zied, closed] = [boutique.id, a.id, z.id, c.id];
  await ordered(boutique, "2026-11-20T10:00:00Z", "delivered", 10000);
  await ordered(boutique, "2026-12-02T10:00:00Z", "returned", 7000);
  await ordered(boutique, "2026-12-03T10:00:00Z", "canceled", 5000);
  await ordered(boutique, "2026-12-15T09:00:00Z", "received", 3000);
  await ordered(a, "2026-12-04T10:00:00Z", "delivered", 8500);
  await ordered(a, "2026-12-05T10:00:00Z", "returned", 4500);
  await ordered(z, "2026-12-06T10:00:00Z", "canceled", 9000);
  await ordered(c, "2026-12-07T10:00:00Z", "delivered", 6000);
  await h.q(
    `update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, phone_verified_at = null where id = $1`,
    [c.id],
  );
  // Before both the period and the 30 days: nowhere.
  await ordered(boutique, "2026-10-01T10:00:00Z", "delivered", 99000);
  // September: 103 customers with one order each, three more than the report names; all delivered at 1000.
  for (let i = 0; i < 103; i++)
    await ordered(
      await person(`Client ${String(i).padStart(3, "0")}`),
      "2026-09-10T10:00:00Z",
      "delivered",
      1000,
    );
}

// ---- ratings and claims --------------------------------------------------------------------------------------------------------------------

const rating = async (
  driver: Driver,
  stars: number,
  when: string,
  by: "customer" | "recipient" = "recipient",
  tags: string[] = [],
) => {
  // The order's `created_at` is the database's now, later than every period below (they end on 15 December 2026): in no customers report.
  const m = await h.delivery(driver.id, { n: 1 });
  const author =
    by === "customer"
      ? (await h.one(`select created_by from core.orders where id = $1`, [m.order])).created_by
      : null;
  await h.q(
    `insert into core.delivery_ratings (order_id, driver_id, rated_by, author_id, stars, tags, rated_at)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [m.order, driver.id, by, author, stars, tags, when],
  );
  return m;
};
const claim = async (order: string, category: string, when: string) => {
  await h.q(
    category === "contact"
      ? `insert into core.tickets (order_id, category, created_at, updated_at) values ($1, $2, $3, $3)`
      : `insert into core.tickets (order_id, opened_by, category, created_at) select id, created_by, $2, $3 from core.orders where id = $1`,
    [order, category, when],
  );
};

async function seedSatisfaction() {
  // Ratings. Weeks of 1 to 15 December 2026 (a Tuesday): 1-6, 7-13, 14-15.
  //   week 1: Amine 5 (customer, fast courteous) at midnight in Tunis on the 1st; Amine 4 (recipient) at 23:59:59 on the 6th
  //   week 2: Amine 3 (customer, late) at 00:30 on the 7th; Bilel 5 (customer, careful) on the 10th
  //   week 3: Chokri 2 (recipient) on the 14th; Bilel 1 (customer, late) one minute before the read
  //   -> 6 ratings, 20 stars, 4 by customers, 2 by recipients; Amine 3 (12), Bilel 2 (6), Chokri 1 (2)
  // Out of the period: after the read (15th, 13:00 Tunis); 30 November 23:59:59 (Amine 1); 1 October (Amine 4).
  const first = await rating(amine, 5, "2026-11-30T23:00:00Z", "customer", ["fast", "courteous"]);
  await rating(amine, 4, "2026-12-06T22:59:59Z");
  await rating(amine, 3, "2026-12-06T23:30:00Z", "customer", ["late"]);
  await rating(bilel, 5, "2026-12-10T10:00:00Z", "customer", ["careful"]);
  await rating(chokri, 2, "2026-12-14T10:00:00Z");
  await rating(bilel, 1, "2026-12-15T10:59:00Z", "customer", ["late"]);
  await rating(bilel, 5, "2026-12-15T12:00:00Z");
  await rating(amine, 1, "2026-11-30T22:59:59Z");
  await rating(amine, 4, "2026-10-01T10:00:00Z");

  // Claims: damage at midnight of the 1st (week 1); delay at 00:30 of the 7th and billing on the 8th (week 2); delay on the 15th (week 3):
  // damage 1, delay 2, billing 1 -> 4. Out: a contact request, one after the read, one at 23:59:59 on 30 November.
  await claim(first.order, "damage", "2026-11-30T23:00:00Z");
  await claim(first.order, "delay", "2026-12-06T23:30:00Z");
  await claim(first.order, "billing", "2026-12-08T09:00:00Z");
  await claim(first.order, "delay", "2026-12-15T10:00:00Z");
  await claim(first.order, "contact", "2026-12-09T09:00:00Z");
  await claim(first.order, "other", "2026-12-15T11:00:01Z");
  await claim(first.order, "loss", "2026-11-30T22:59:59Z");

  // One finished mission in the period for Amine and one for Bilel; Chokri is rated without any.
  await seed.picked(first.order, ms("2026-12-02T08:00:00Z"));
  await seed.finish(first.mission, { to: ms("2026-12-02T12:00:00Z") });
  await seed.handed(first.order, first.parcels[0]!, amine.id, ms("2026-12-02T12:00:00Z"));
  await seed.finish((await h.delivery(bilel.id, { n: 1 })).mission, {
    kind: "pickup",
    to: ms("2026-12-03T12:00:00Z"),
  });
}

beforeAll(async () => {
  h = await startDelivery({ reports: true, records: true });
  h.clock.now = NOW;
  for (const role of ["management", "operations", "agent", "logistics", "customer_service"])
    staff[role] = await h.staff(role);
  const driver = async (name: string) => {
    const d = await h.driver();
    await h.q(`update core.accounts set full_name = $2 where id = $1`, [d.id, name]);
    return d;
  };
  amine = await driver("Amine Test");
  bilel = await driver("Bilel Test");
  chokri = await driver("Chokri Test");
  await seedCustomers();
  await seedSatisfaction();
}, 300_000);
afterAll(async () => {
  await h?.stop();
});

const counts = (
  orders: number,
  canceled: number,
  returned: number,
  revenue_millimes: number | null,
) => ({ orders, canceled, returned, revenue_millimes });
const listed = (r: Json) =>
  (r.by_customer as Json[]).map((c) => [c.customer_id, c.kind, c.name, c.orders]);

describe("XB4 BO-17 T31: the customers report", () => {
  it("BO-17 T31: orders, canceled orders, returns and revenue of each customer; a closed account has no name", async () => {
    expect(await report("customers", ...DAYS_30)).toEqual({
      from: DAYS_30[0],
      to: DAYS_30[1],
      generated_at: at(NOW),
      total: { customers: 4, ...counts(8, 2, 2, 39000) },
      by_customer: [
        { customer_id: company, kind: "company", name: "Boutique Test", ...counts(4, 1, 1, 20000) },
        { customer_id: amel, kind: "person", name: "Amel Test", ...counts(2, 0, 1, 13000) },
        { customer_id: zied, kind: "person", name: "Zied Test", ...counts(1, 1, 0, 0) },
        { customer_id: closed, kind: "person", name: null, ...counts(1, 0, 0, 6000) },
      ],
      other_customers: { customers: 0, ...counts(0, 0, 0, 0) },
    });
  });

  it("BO-17: the customers and their orders are those of the orders report, the named ones and the others", async () => {
    const periods: [string, string][] = [[...DAYS_30], ["2026-09-01", "2026-09-30"]];
    for (const period of periods) {
      const customers = await report("customers", ...period);
      const orders = await report("orders", ...period);
      expect(listed(customers)).toEqual(listed(orders));
      expect(customers.total.orders).toBe(orders.total);
      expect([customers.other_customers.customers, customers.other_customers.orders]).toEqual([
        orders.other_customers.customers,
        orders.other_customers.orders,
      ]);
    }
    const many = await report("customers", "2026-09-01", "2026-09-30");
    expect(many.by_customer).toHaveLength(100);
    expect(many.other_customers).toEqual({ customers: 3, ...counts(3, 0, 0, 3000) });
    expect(many.total).toEqual({ customers: 103, ...counts(103, 0, 0, 103000) });
  });

  it("BO-17: revenue, orders and returns are those of the customer's record (A11) over the same 30 days", async () => {
    const r = await report("customers", ...DAYS_30);
    for (const id of [company, amel, zied]) {
      const line = (r.by_customer as Json[]).find((c) => c.customer_id === id)!;
      const record = await get(`/v1/customer-records/${id}`);
      expect(record.status, JSON.stringify(record.body)).toBe(200);
      expect([line.orders, line.returned, line.revenue_millimes]).toEqual([
        record.body.orders_30d,
        record.body.returned_30d,
        record.body.revenue_30d_millimes,
      ]);
    }
  });

  it("DR02: the revenue is null for agent, logistics and customer service, everywhere, at the database too", async () => {
    for (const role of ["agent", "logistics", "customer_service"]) {
      const r = await report("customers", ...DAYS_30, role);
      expect(r.total, role).toEqual({ customers: 4, ...counts(8, 2, 2, null) });
      expect(r.by_customer.map((c: Json) => c.revenue_millimes)).toEqual([null, null, null, null]);
      expect(r.other_customers).toEqual({ customers: 0, ...counts(0, 0, 0, null) });
      // Two named at most, so the others hold figures.
      const raw = await asApp(
        h.testDb,
        { user: staff[role]!.id, role },
        `select core.customers_report('2026-11-16', '2026-12-15', 2) as body`,
        [],
      );
      const body = raw[0]!.body as Json;
      expect(body.other_customers, role).toEqual({ customers: 2, ...counts(2, 1, 0, null) });
      expect(JSON.stringify(body).match(/"revenue_millimes": ?(?!null)/g)).toBeNull();
    }
    const operations = await report("customers", ...DAYS_30, "operations");
    expect(operations.total.revenue_millimes).toBe(39000);
  });
});

const slice = (from: string, to: string, ratings: number, stars_total: number, claims: number) => ({
  from,
  to,
  ratings,
  stars_total,
  claims,
});
const total = (ratings: number, stars_total: number, by_customers: number, claims: number) => ({
  ratings,
  stars_total,
  by_customers,
  by_recipients: ratings - by_customers,
  claims,
});
const stars = (five: number, four: number, three: number, two: number, one: number) =>
  [five, four, three, two, one].map((ratings, i) => ({ stars: 5 - i, ratings }));
const tags = (fast: number, courteous: number, careful: number, late: number) =>
  Object.entries({ fast, courteous, careful, late }).map(([tag, ratings]) => ({ tag, ratings }));
const categories = (damage: number, loss: number, delay: number, billing: number, other: number) =>
  Object.entries({ damage, loss, delay, billing, other }).map(([category, claims]) => ({
    category,
    claims,
  }));
const sum = (rows: Json[], key: string) => rows.reduce((n, r) => n + (r[key] as number), 0);

describe("XB4 BO-17 T31: the satisfaction report", () => {
  const of = (driver: Driver, name: string, ratings: number, stars_total: number) => ({
    driver_id: driver.id,
    name,
    has_page: true,
    ratings,
    stars_total,
  });

  it("BO-17 T31: ratings and claims of the period, weeks from Monday cut at both ends, no contact request", async () => {
    expect(await report("satisfaction", ...PERIOD)).toEqual({
      from: PERIOD[0],
      to: PERIOD[1],
      generated_at: at(NOW),
      period_unit: "week",
      total: total(6, 20, 4, 4),
      by_stars: stars(2, 1, 1, 1, 1),
      by_tag: tags(1, 1, 1, 2),
      by_category: categories(1, 0, 2, 1, 0),
      by_period: [
        slice("2026-12-01", "2026-12-06", 2, 9, 1),
        slice("2026-12-07", "2026-12-13", 2, 8, 2),
        slice("2026-12-14", "2026-12-15", 2, 3, 1),
      ],
      by_driver: [
        of(amine, "Amine Test", 3, 12),
        of(bilel, "Bilel Test", 2, 6),
        of(chokri, "Chokri Test", 1, 2),
      ],
    });
  });

  it("BO-17: weeks up to 92 days, months above, each list summing to the total", async () => {
    expect((await report("satisfaction", "2026-09-15", "2026-12-15")).period_unit).toBe("week");
    const r = await report("satisfaction", "2026-09-14", "2026-12-15");
    expect(r.period_unit).toBe("month");
    // October adds Amine's 4; November his 1 and the claim of the 30th.
    expect(r.by_period).toEqual([
      slice("2026-09-14", "2026-09-30", 0, 0, 0),
      slice("2026-10-01", "2026-10-31", 1, 4, 0),
      slice("2026-11-01", "2026-11-30", 1, 1, 1),
      slice("2026-12-01", "2026-12-15", 6, 20, 4),
    ]);
    expect(r.total).toEqual(total(8, 25, 4, 5));
    expect(sum(r.by_stars, "ratings")).toBe(8);
    expect(sum(r.by_period, "ratings")).toBe(8);
    expect(sum(r.by_period, "stars_total")).toBe(25);
    expect(sum(r.by_period, "claims")).toBe(5);
    expect(sum(r.by_category, "claims")).toBe(5);
    expect(sum(r.by_driver, "ratings")).toBe(8);
    expect(sum(r.by_driver, "stars_total")).toBe(25);
  });

  it("BO-17: the days are Tunis days at both ends, and nothing after the read counts", async () => {
    const day = async (d: string) => {
      const r = await report("satisfaction", d, d);
      return [r.total.ratings, r.total.stars_total, r.total.claims];
    };
    expect(await day("2026-11-30")).toEqual([1, 1, 1]);
    expect(await day("2026-12-01")).toEqual([1, 5, 1]);
    expect(await day("2026-12-06")).toEqual([1, 4, 0]);
    expect(await day("2026-12-07")).toEqual([1, 3, 1]);
    expect(await day("2026-12-15")).toEqual([1, 1, 1]);
  });

  it("BO-17: the ratings of each driver are those of the drivers report, whose other figures stay", async () => {
    const periods: [string, string][] = [[...PERIOD], [...DAYS_30], ["2026-09-14", "2026-12-15"]];
    for (const period of periods) {
      const satisfaction = await report("satisfaction", ...period);
      const drivers = await report("drivers", ...period);
      const notes = (r: Json) => [r.driver_id, r.ratings, r.stars_total];
      expect(notes(drivers.total)).toEqual(notes(satisfaction.total));
      const rows = (list: Json[]) =>
        list
          .filter((r) => r.ratings > 0)
          .map(notes)
          .sort();
      expect(rows(drivers.by_driver)).toEqual(rows(satisfaction.by_driver));
    }
    const drivers = await report("drivers", ...PERIOD);
    expect(
      drivers.by_driver.map((d: Json) => [
        d.name,
        d.missions,
        d.succeeded,
        d.deliveries,
        d.ratings,
      ]),
    ).toEqual([
      ["Amine Test", 1, 1, 1, 3],
      ["Bilel Test", 1, 1, 0, 2],
      ["Chokri Test", 0, 0, 0, 1],
    ]);
    expect(drivers.total).toMatchObject({ missions: 2, succeeded: 2, deliveries: 1 });
  });

  it("BO-17: the ratings of a driver are those of their page (A13) over the same 30 days", async () => {
    const r = await report("satisfaction", ...DAYS_30);
    const figures: [Driver, number, number][] = [
      [amine, 4, 13],
      [bilel, 2, 6],
      [chokri, 1, 2],
    ];
    for (const [driver, ratings, starsTotal] of figures) {
      const page = await get(`/v1/drivers/${driver.id}/performance`);
      expect(page.status, JSON.stringify(page.body)).toBe(200);
      const line = (r.by_driver as Json[]).find((d) => d.driver_id === driver.id)!;
      expect([page.body.ratings, page.body.stars_total]).toEqual([ratings, starsTotal]);
      expect([line.ratings, line.stars_total]).toEqual([ratings, starsTotal]);
    }
  });
});

describe("XB4 BO-17 DR32: refusals and empty periods", () => {
  it("BO-17: a period with nothing gives zeros and empty lists", async () => {
    expect(await report("customers", "2025-01-01", "2025-01-31")).toMatchObject({
      total: { customers: 0, ...counts(0, 0, 0, 0) },
      by_customer: [],
      other_customers: { customers: 0, ...counts(0, 0, 0, 0) },
    });
    const r = await report("satisfaction", "2025-01-01", "2025-01-31");
    expect(r).toMatchObject({
      total: total(0, 0, 0, 0),
      by_stars: stars(0, 0, 0, 0, 0),
      by_tag: tags(0, 0, 0, 0),
      by_category: categories(0, 0, 0, 0, 0),
      by_driver: [],
    });
    expect(sum(r.by_period, "ratings")).toBe(0);
  });

  it("BO-17: both reads refuse a period that ends before it starts and one over 366 days", async () => {
    for (const name of ["customers", "satisfaction"])
      for (const [from, to, reason] of [
        ["2026-12-02", "2026-12-01", "invalid"],
        ["2026-01-01", "2027-01-02", "tooLong"],
      ] as const) {
        const res = await get(`/v1/reports/${name}?from=${from}&to=${to}`);
        expect(res.status).toBe(400);
        expect(res.body.error).toMatchObject({
          code: "VALIDATION_FAILED",
          fields: [{ name: "to", reason }],
        });
      }
  });

  it("BO-17 T31: the report on screen is printed as a PDF, and a row without its cells is refused", async () => {
    const send = async (rows: string[][]) =>
      h.app.inject({
        method: "POST",
        url: "/v1/reports/pdf",
        remoteAddress: "10.147.200.1",
        headers: { cookie: `session=${staff.management!.cookie}`, origin: ORIGIN },
        payload: {
          report: "customers",
          lang: "ar",
          from: PERIOD[0],
          to: PERIOD[1],
          generated_at: at(NOW),
          tables: [
            {
              title: "العملاء",
              columns: [
                { label: "العميل", numeric: false },
                { label: "الطلبات", numeric: true },
              ],
              rows,
            },
          ],
          note: "",
        },
      });
    const made = await send([["Amel Test", "2"]]);
    expect(made.statusCode, made.body).toBe(200);
    expect(made.headers["content-type"]).toBe("application/pdf");
    expect(made.headers["cache-control"]).toBe("no-store");
    expect(made.headers["content-disposition"]).toBe(
      'attachment; filename="gofast-rapport-clients-2026-12-01-2026-12-15.pdf"',
    );
    expect(made.rawPayload.subarray(0, 5).toString()).toBe("%PDF-");
    const bad = await send([["Amel Test"]]);
    expect(bad.statusCode).toBe(400);
    expect((bad.json() as Json).error.fields).toEqual([
      { name: "tables.0.rows.0", reason: "minItems" },
    ]);
    const uneven = await send([["Amel Test", "2", "3"]]);
    expect((uneven.json() as Json).error.fields).toEqual([{ name: "tables", reason: "invalid" }]);
  });

  it("DR32: cashier, driver and merchant are refused by the database itself", async () => {
    for (const role of ["cashier", "driver", "merchant"]) {
      const user = await account(h.testDb, role);
      for (const call of [
        "core.customers_report('2026-12-01', '2026-12-31', 100)",
        "core.satisfaction_report('2026-12-01', '2026-12-31', now(), 'week')",
      ])
        expect(await codeOf(asApp(h.testDb, { user, role }, `select ${call}`, [])), role).toBe(
          "42501",
        );
    }
  });
});

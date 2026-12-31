/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { multipartForm } from "../contact/multipart-form.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { invoiceModel } from "../invoices/documents/model.ts";
import { invoicesOptions } from "../invoices/wiring.ts";
import { OrderImportsRepo } from "../merchants/import/imports.repo.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { expectDbError, startRedis, startTestDb, type TestDb } from "./harness.ts";

// ADM4 (CMD-04, R204, R205, R207, T38): the night, rain and high-demand surcharges over HTTP, against a real database and Redis: their values
// asked by admin and approved by management, the switch, what the quote names, and what an order and an import hold. All data and amounts
// are fake test values.

const ORIGIN = "https://gofast.example";
const SECRET = "s".repeat(40);
let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
const square = (lon: number, lat: number) =>
  `ST_Multi(ST_GeomFromText('POLYGON((${lon} ${lat}, ${lon + 0.1} ${lat}, ${lon + 0.1} ${lat + 0.1}, ${lon} ${lat + 0.1}, ${lon} ${lat}))', 4326))::geography`;
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const ZONES = { alpha: randomUUID(), bravo: randomUUID() };
const PIN = { from: { x: 10.05, y: 36.05 }, to: { x: 10.15, y: 36.05 } };

/** The API clock: a Tunis wall-clock time of tomorrow (Africa/Tunis is UTC+1). Never earlier than the date of the sessions. */
const DAY = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
const tunis = (time: string, days = 0) => Date.parse(`${DAY}T${time}:00+01:00`) + days * 86_400_000;
const NOON = tunis("12:00");
let clock = NOON;
const now = () => new Date(clock);

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  await q(
    `insert into core.zones (id, name, name_ar, name_en, governorate, area, active) values
       ($1, 'Alpha', 'ألفا', 'Alpha town', 'Tunis', ${square(10, 36)}, true),
       ($2, 'Bravo', 'برافو', 'Bravo town', 'Ariana', ${square(10.1, 36)}, true)`,
    [ZONES.alpha, ZONES.bravo],
  );
  await q("update core.pricing_settings set weight_per_kg_millimes = 1000");
  const deps = { db: appDb, redis, authSecret: SECRET, totpKey: Buffer.alloc(32, 6), now };
  const auth = authOptions(
    { nodeEnv: "test", allowedOrigins: [ORIGIN] },
    { ...deps, now: undefined },
  );
  const merged = mergeOptions(
    auth,
    pricingOptions(deps),
    ordersOptions(deps),
    merchantsOptions({ ...deps, imports: { redis, authSecret: SECRET } }),
    invoicesOptions(deps),
  );
  app = await createApp(
    { trustProxy: false },
    {
      ...auth,
      controllers: merged.controllers,
      providers: merged.providers,
      idempotency: new DbIdempotencyStore(appDb),
    },
  );
}, 240_000);
afterAll(async () => {
  await app?.close();
  await appDb?.close();
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
});

type Res = { statusCode: number; json: () => any };
let ipSeq = 0;
const call = (
  method: "GET" | "POST" | "PATCH",
  url: string,
  opts: { body?: unknown; who?: Who; key?: string } = {},
): Promise<Res> =>
  app.inject({
    method,
    url,
    remoteAddress: `10.89.0.${(ipSeq += 1) % 250}`,
    payload: opts.body as object | undefined,
    headers: {
      ...(opts.who ? { cookie: `session=${opts.who.cookie}`, origin: ORIGIN } : {}),
      ...(method === "POST" ? { "idempotency-key": opts.key ?? randomUUID() } : {}),
    },
  }) as unknown as Promise<Res>;
const refusal = (r: Res) => [
  r.statusCode,
  r.json().error?.code,
  (r.json().error?.fields ?? []).map((f: any) => `${f.name}:${f.reason}`),
];
const ok = (r: Res, status = 200) => {
  expect(r.statusCode, JSON.stringify(r.json())).toBe(status);
  return r.json();
};

let phoneSeq = 0;
type Who = { id: string; cookie: string; phone: string };
async function person(role: string): Promise<Who> {
  const customer = role === "individual" || role === "merchant";
  phoneSeq += 1;
  const phone = `+2162277${String(1000 + phoneSeq)}`;
  const id = (
    await q(
      `insert into core.accounts (kind, role, full_name, phone_e164, phone_verified_at) values ($1, $2, 'Test Majoration', $3, ${customer ? "now()" : "null"}) returning id`,
      [role === "merchant" ? "merchant" : customer ? "customer" : "staff", role, phone],
    )
  ).rows[0].id as string;
  if (role === "merchant") {
    const company = (
      await q(
        "insert into core.companies (legal_name) values ('Boutique Test Majoration') returning id",
      )
    ).rows[0].id as string;
    await q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
      [company, id],
    );
  }
  const validFrom = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
  const driver =
    role === "driver"
      ? {
          deviceId: (
            await q(
              `insert into core.driver_devices (driver_id, device_hash, pin_hash) values ($1, $2, 'x') returning id`,
              [id, randomUUID().replace(/-/g, "").padEnd(43, "A")],
            )
          ).rows[0].id as string,
          bearer: false,
        }
      : undefined;
  return {
    id,
    phone,
    cookie: await new SessionStore(redis).create(id, !customer, validFrom, driver),
  };
}

let admin: Who;
let mgmt: Who;
let ops: Who;
let agent: Who;
beforeAll(async () => {
  admin = await person("admin");
  mgmt = await person("management");
  ops = await person("operations");
  agent = await person("agent");
});

const ask = (setting: string, value: number | null, who = admin) =>
  call("POST", "/v1/setting-changes", { who, body: { setting, value } });
const approve = (id: string, who = mgmt) =>
  call("POST", `/v1/setting-changes/${id}/approve`, { who });
/** A value by request and approval (ADM3), the only way to one. */
const value = async (setting: string, amount: number) => {
  const { id } = ok(await ask(setting, amount), 201);
  ok(await approve(id));
};
const turn = (code: string, active: boolean, who = ops) =>
  call("PATCH", `/v1/surcharges/${code}`, { who, body: { active } });
const listed = async (who = ops) =>
  Object.fromEntries(
    ok(await call("GET", "/v1/surcharges", { who })).items.map((s: any) => [s.code, s]),
  );
const switches = async () =>
  (
    await q(
      "select actor_id, actor_role, entity, entity_id, details from gestion.audit_events where action = 'surchargeSwitched' order by at, id",
    )
  ).rows as any[];
/** Which surcharges are on, for one test. */
const only = async (...codes: string[]) => {
  for (const code of ["night", "rain", "demand"]) ok(await turn(code, codes.includes(code)));
};

const quoted = async (customerId?: string, pickupStart?: string) =>
  ok(
    await call("POST", "/v1/quotes", {
      who: customerId ? agent : undefined,
      body: {
        service: "standard",
        parcel_type: "small",
        parcels: [{ weight_g: 1000 }],
        departure: { text: "12 Rue Test Majoration", pin: PIN.from },
        arrival: { text: "34 Avenue Test Majoration", pin: PIN.to },
        ...(customerId ? { customer_id: customerId } : {}),
        ...(pickupStart ? { pickup_start_at: pickupStart } : {}),
      },
    }),
    201,
  );
const lineOf = (lines: any[]) => lines.find((l) => l.kind === "surcharge").millimes as number;
const iso = (at: number) => new Date(at).toISOString();
const window = (start: string) => ({
  start_at: start,
  end_at: iso(Date.parse(start) + 2 * 3_600_000),
});
/** The order of a quote, placed by staff for its customer with a pickup slot starting at `slot`. */
const placeAs = (client: Who, quote: any, slot: string) =>
  call("POST", "/v1/orders", {
    who: agent,
    body: {
      quote_id: quote.id,
      accepted_total_millimes: quote.total_millimes,
      customer_id: client.id,
      sender: {
        name: "Expediteur Test",
        phone: client.phone,
        address: { text: "12 Rue Test Majoration", pin: PIN.from },
        slot: window(slot),
      },
      recipient: {
        name: "Destinataire Test",
        phone: "+21620777001",
        address: { text: "34 Avenue Test Majoration", pin: PIN.to },
        sms_locale: "fr",
      },
      parcel: {
        type: "small",
        parcels: [{ weight_g: 1000 }],
        content: "Documents",
        fragile: false,
        packaging: false,
      },
      service: { code: "standard" },
      payment_mode: "cashPickup",
      terms_accepted: true,
    },
  });
/** A quote and the order placed from it, both for the same pickup slot; `between` runs after the quote. */
async function quoteThenOrder(
  between: () => Promise<void> = async () => {},
  slot = iso(clock + 24 * 3_600_000),
) {
  const client = await person("individual");
  const quote = await quoted(client.id, slot);
  await between();
  const order = ok(await placeAs(client, quote, slot), 201);
  expect(order.total_millimes).toBe(quote.total_millimes);
  return { id: order.id as string, quote, order };
}
/** What `core.orders` keeps: the surcharges by name, and the line they make. */
async function kept(id: string) {
  const row = (
    await q("select surcharges, lines, total_millimes from core.orders where id = $1", [id])
  ).rows[0];
  const list = row.surcharges as { millimes: number }[];
  expect(
    list.reduce((sum, x) => sum + x.millimes, 0),
    "the list sums to the line",
  ).toBe(lineOf(row.lines));
  return { list, total: Number(row.total_millimes) };
}

const RAIN = { code: "rain", millimes: 1500, ceiling_millimes: 1500 };
const DEMAND = { code: "demand", millimes: 800, ceiling_millimes: 1000 };
const NIGHT = { code: "night", millimes: 700, ceiling_millimes: 700 };

describe("T38 CMD-04: values, switch and roles", () => {
  it("T38: at the start all three are off, with no value: nothing is invented", async () => {
    const all = await listed();
    expect(Object.keys(all)).toEqual(["night", "rain", "demand"]);
    for (const [code, s] of Object.entries(all))
      expect(s).toEqual({
        code,
        active: false,
        amount_millimes: null,
        ceiling_millimes: null,
        start_hour: null,
        end_hour: null,
      });
    const quote = await quoted();
    expect(quote.surcharges).toEqual([]);
    expect(quote.surcharge).toBeNull();
    expect(lineOf(quote.lines)).toBe(0);
  });

  it("T38: switching on is refused while a value is missing, by the API and by the table", async () => {
    for (const code of ["night", "rain", "demand"]) {
      expect(refusal(await turn(code, true))).toEqual([
        422,
        "RULE_REFUSED",
        ["active:surchargeIncomplete"],
      ]);
      await expectDbError(
        q(`update core.pricing_settings set ${code}_active = true`),
        /violates check/,
      );
    }
    await value("rain_surcharge_millimes", 1500);
    expect(refusal(await turn("rain", true))[2]).toEqual(["active:surchargeIncomplete"]);
    await expectDbError(q("update core.pricing_settings set rain_active = true"), /violates check/);
    expect(await switches()).toEqual([]);
  });

  it("T38 CC3: a value of a surcharge is asked by admin, never approved by its author, and never null", async () => {
    const author = await person("admin");
    const { id } = ok(await ask("rain_ceiling_millimes", 1500, author), 201);
    await q("update core.accounts set role = 'management' where id = $1", [author.id]);
    const res = await approve(id, author);
    expect([res.statusCode, res.json().error.code]).toEqual([403, "SAME_ACTOR"]);
    expect((await listed()).rain.ceiling_millimes).toBeNull();
    ok(await approve(id));
    expect((await listed()).rain.ceiling_millimes).toBe(1500);
    expect(refusal(await ask("rain_ceiling_millimes", null))).toEqual([
      400,
      "VALIDATION_FAILED",
      ["value:invalid"],
    ]);
    expect(refusal(await ask("night_start_hour", 24))[0]).toBe(400);
    expect(refusal(await ask("rain_surcharge_millimes", 0))[0]).toBe(400);
    // the values are those of listSurcharges, not of listSettings
    const settings = ok(await call("GET", "/v1/settings", { who: mgmt }));
    expect(settings.items.map((s: any) => s.setting)).not.toContain("rain_ceiling_millimes");
  });

  it("T38: switched on once every value is approved; the same call again writes nothing; each change is audited", async () => {
    await value("demand_surcharge_millimes", 800);
    await value("demand_ceiling_millimes", 1000);
    await value("night_surcharge_millimes", 700);
    await value("night_ceiling_millimes", 700);
    await value("night_start_hour", 22);
    expect(refusal(await turn("night", true))[2]).toEqual(["active:surchargeIncomplete"]);
    await value("night_end_hour", 6);

    const on = ok(await turn("rain", true));
    expect(on).toEqual({
      code: "rain",
      active: true,
      amount_millimes: 1500,
      ceiling_millimes: 1500,
      start_hour: null,
      end_hour: null,
    });
    ok(await turn("rain", true));
    expect(await switches()).toEqual([
      {
        actor_id: ops.id,
        actor_role: "operations",
        entity: "surcharge",
        entity_id: "rain",
        details: { code: "rain", before: false, after: true },
      },
    ]);
    ok(await turn("rain", false, admin));
    expect((await switches()).map((e) => [e.actor_role, e.details.after])).toEqual([
      ["operations", true],
      ["admin", false],
    ]);
    const night = ok(await turn("night", true));
    expect(night).toMatchObject({ active: true, start_hour: 22, end_hour: 6 });
    expect(night).not.toHaveProperty("applies_now");
  });

  it("DR14 DR15: who reads and who switches; a refusal writes nothing, and the database reads the stored role", async () => {
    const before = await switches();
    for (const role of [
      "management",
      "accountant",
      "agent",
      "logistics",
      "driver",
      "individual",
      "merchant",
    ]) {
      const who = await person(role);
      expect((await turn("demand", true, who)).statusCode, `${role} switches`).toBe(403);
      expect((await call("GET", "/v1/surcharges", { who })).statusCode, `${role} reads`).toBe(
        ["management", "accountant"].includes(role) ? 200 : 403,
      );
    }
    const gone = await person("operations");
    await q("update core.accounts set role = 'agent' where id = $1", [gone.id]);
    expect((await turn("demand", true, gone)).statusCode).toBe(403);
    expect(await switches()).toEqual(before);
    expect((await listed()).demand.active).toBe(false);
  });

  it("T38: the quote names each surcharge with its amount and ceiling, and the line is their sum", async () => {
    await only("night", "rain", "demand");
    const quote = await quoted(undefined, iso(tunis("23:00", 1)));
    expect(quote.surcharges).toEqual([NIGHT, RAIN, DEMAND]);
    expect(quote.surcharge).toEqual({ code: "rain", ceiling_millimes: 1500 });
    expect(lineOf(quote.lines)).toBe(3000);
    expect(ok(await call("GET", `/v1/quotes/${quote.id}`)).surcharges).toEqual(quote.surcharges);
    const day = await quoted(undefined, iso(tunis("10:00", 1)));
    expect(day.surcharges).toEqual([RAIN, DEMAND]);
    expect(lineOf(day.lines)).toBe(2300);
    expect(quote.total_millimes - day.total_millimes).toBe(700);
  });

  it("R207: a surcharge above its ceiling is refused at the request, the approval and the switch", async () => {
    for (const code of ["night", "rain", "demand"]) ok(await turn(code, false));
    await q(
      "update core.pricing_settings set demand_surcharge_millimes = null, demand_ceiling_millimes = null",
    );
    const pending = ok(await ask("demand_surcharge_millimes", 900), 201).id as string;
    await value("demand_ceiling_millimes", 500);
    expect(refusal(await approve(pending))).toEqual([
      409,
      "STATE_CONFLICT",
      ["status:amountAboveCeiling"],
    ]);
    expect(refusal(await ask("demand_surcharge_millimes", 501))).toEqual([
      400,
      "VALIDATION_FAILED",
      ["value:amountAboveCeiling"],
    ]);
    await value("demand_surcharge_millimes", 500);
    expect(refusal(await ask("demand_ceiling_millimes", 499))[2]).toEqual([
      "value:amountAboveCeiling",
    ]);
    // a row from before the rule
    await q("update core.pricing_settings set demand_surcharge_millimes = 600");
    expect(refusal(await turn("demand", true))).toEqual([
      422,
      "RULE_REFUSED",
      ["active:amountAboveCeiling"],
    ]);
    // the values the tests after this one go on with
    await q(
      "update core.pricing_settings set demand_surcharge_millimes = 800, demand_ceiling_millimes = 1000",
    );
  });
});

describe("R205: the price a customer was quoted is held", () => {
  it("T38 R205: rain switched on between the quote and the order: the order is made at the quoted total", async () => {
    await only();
    const { quote, order } = await quoteThenOrder(() => only("rain"));
    expect(lineOf(quote.lines)).toBe(0);
    expect(lineOf(order.lines)).toBe(0);
  });

  it("T38 R205: rain switched off between the quote and the order: the order keeps it", async () => {
    await only("rain", "demand");
    const { order } = await quoteThenOrder(() => only());
    expect(lineOf(order.lines)).toBe(2300);
  });

  it.each([
    ["none", [] as string[], 0],
    ["one", ["rain"], 1500],
  ])(
    "T38 R205: an edit that re-prices keeps the surcharge of the order (%s paid)",
    async (_, paid, held) => {
      await only(...paid);
      const { id, order } = await quoteThenOrder();
      await only(...(paid.length > 0 ? [] : ["rain", "demand"]));
      const edit = (accepted: number | null) =>
        call("PATCH", `/v1/orders/${id}`, {
          who: agent,
          body: { accepted_total_millimes: accepted, parcel: { parcels: [{ weight_g: 6000 }] } },
        });
      const preview = ok(await edit(null));
      expect(lineOf(preview.lines)).toBe(held);
      expect(preview.total_millimes).toBeGreaterThan(order.total_millimes);
      const applied = ok(await edit(preview.total_millimes));
      expect(applied.applied).toBe(true);
      expect(lineOf(applied.lines)).toBe(held);
    },
  );
});

describe("T38 ADM4: the pickup slot decides the night surcharge", () => {
  it.each([
    ["21:59", 1, 0],
    ["22:00", 1, 700],
    ["00:30", 2, 700],
    ["05:59", 2, 700],
    ["06:00", 2, 0],
  ])("T38: a pickup slot at %s (day %s), quoted at noon, pays %s", async (time, days, night) => {
    await only("night");
    const { id, quote, order } = await quoteThenOrder(undefined, iso(tunis(time, days)));
    expect(quote.surcharges).toEqual(night ? [NIGHT] : []);
    expect(lineOf(order.lines)).toBe(night);
    expect((await kept(id)).list).toEqual(quote.surcharges);
  });

  it("T38: a day slot ordered in the middle of the night pays nothing", async () => {
    await only("night");
    clock = tunis("23:00");
    const { order, quote } = await quoteThenOrder(undefined, iso(tunis("10:00", 1)));
    expect(quote.surcharges).toEqual([]);
    expect(lineOf(order.lines)).toBe(0);
    clock = NOON;
  });

  it("T38: an order whose slot is not the quoted one is refused on sender.slot", async () => {
    await only("night");
    const client = await person("individual");
    for (const [from, to] of [
      [tunis("23:00", 1), tunis("10:00", 1)],
      [tunis("10:00", 1), tunis("11:00", 1)],
    ]) {
      const quote = await quoted(client.id, iso(from!));
      expect(refusal(await placeAs(client, quote, iso(to!)))).toEqual([
        422,
        "RULE_REFUSED",
        ["sender.slot:quoteChanged"],
      ]);
    }
  });

  it("T38: a quote with no slot is refused only for a slot that carries a night surcharge now", async () => {
    await only("night");
    const client = await person("individual");
    const quote = await quoted(client.id);
    expect(quote.surcharges).toEqual([]);
    expect(refusal(await placeAs(client, quote, iso(tunis("23:00", 1))))).toEqual([
      422,
      "RULE_REFUSED",
      ["sender.slot:quoteChanged"],
    ]);
    ok(await placeAs(client, quote, iso(tunis("10:00", 1))), 201);
    await only();
    ok(await placeAs(client, await quoted(client.id), iso(tunis("23:00", 1))), 201);
  });

  // The date-time of the contract lets the last three through; neither JavaScript nor PostgreSQL may meet them (RV-22).
  it.each(["tonight", "0000-01-01T00:00:00Z", "2026-12-31T23:59:60Z", "9999-12-31T23:59:59-05:00"])(
    "T38: a pickup_start_at of %s is a 400",
    async (pickup_start_at) => {
      const res = await call("POST", "/v1/quotes", {
        body: {
          service: "standard",
          parcel_type: "small",
          parcels: [{ weight_g: 1000 }],
          departure: { text: "12 Rue Test Majoration", pin: PIN.from },
          arrival: { text: "34 Avenue Test Majoration", pin: PIN.to },
          pickup_start_at,
        },
      });
      expect([res.statusCode, res.json().error.code]).toEqual([400, "VALIDATION_FAILED"]);
      expect(res.json().error.fields[0].name).toBe("pickup_start_at");
    },
  );
});

describe("T38 ADM4: an edit that moves the pickup slot", () => {
  const DAY_SLOT = () => iso(tunis("10:00", 1));
  const NIGHT_SLOT = () => iso(tunis("23:00", 1));
  const edit = (id: string, body: object, accepted: number | null) =>
    call("PATCH", `/v1/orders/${id}`, {
      who: agent,
      body: { accepted_total_millimes: accepted, ...body },
    });
  const move = (start: string) => ({ sender: { slot: window(start) } });
  const others = (lines: any[]) => lines.filter((l) => l.kind !== "surcharge");
  /** Preview, then accept the total it showed. */
  async function applied(id: string, body: object) {
    const preview = ok(await edit(id, body, null));
    expect(preview.applied).toBe(false);
    const done = ok(await edit(id, body, preview.total_millimes));
    expect(done).toMatchObject({ applied: true, surcharges: preview.surcharges });
    return done;
  }

  it("T38: day to night adds the night of today and moves only the surcharge line and the total", async () => {
    await only("night");
    const { id, order } = await quoteThenOrder(undefined, DAY_SLOT());
    const preview = ok(await edit(id, move(NIGHT_SLOT()), null));
    expect(preview.surcharges).toEqual([NIGHT]);
    expect(preview.total_millimes).toBe(order.total_millimes + 700);
    expect(others(preview.lines)).toEqual(others(order.lines));
    expect(refusal(await edit(id, move(NIGHT_SLOT()), order.total_millimes))).toEqual([
      422,
      "RULE_REFUSED",
      ["accepted_total_millimes:quoteChanged"],
    ]);
    await applied(id, move(NIGHT_SLOT()));
    expect(await kept(id)).toEqual({ list: [NIGHT], total: order.total_millimes + 700 });
  });

  it("T38: night to day removes it, even switched off since", async () => {
    await only("night", "rain");
    const { id, order } = await quoteThenOrder(undefined, NIGHT_SLOT());
    await only();
    const done = await applied(id, move(DAY_SLOT()));
    expect(done.surcharges).toEqual([RAIN]);
    expect(done.total_millimes).toBe(order.total_millimes - 700);
    expect(await kept(id)).toEqual({ list: [RAIN], total: order.total_millimes - 700 });
  });

  it("T38: night to night keeps the amount of the order after the amount changed", async () => {
    await only("night");
    const { id, order } = await quoteThenOrder(undefined, NIGHT_SLOT());
    // Written directly: under this file's frozen clock a second approval of one setting reads as outdated.
    const night = (millimes: number) =>
      q(
        "update core.pricing_settings set night_surcharge_millimes = $1, night_ceiling_millimes = $1",
        [millimes],
      );
    await night(900);
    const done = await applied(id, move(iso(tunis("23:30", 1))));
    expect(done.surcharges).toEqual([NIGHT]);
    expect(done.total_millimes).toBe(order.total_millimes);
    expect(await kept(id)).toEqual({ list: [NIGHT], total: order.total_millimes });
    await night(700);
  });

  it("T38: rain switched on later is not gained, by a new weight or by a night slot", async () => {
    await only();
    const { id } = await quoteThenOrder(undefined, DAY_SLOT());
    await only("night", "rain", "demand");
    const heavier = await applied(id, { parcel: { parcels: [{ weight_g: 6000 }] } });
    expect(heavier.surcharges).toEqual([]);
    expect(lineOf(heavier.lines)).toBe(0);
    const moved = await applied(id, move(NIGHT_SLOT()));
    expect(moved.surcharges).toEqual([NIGHT]);
    expect((await kept(id)).list).toEqual([NIGHT]);
  });
});

describe("T38 MER5: one set of surcharges for a whole import", () => {
  async function merchant(): Promise<Who> {
    return person("merchant");
  }
  const HEADER = "Nom;Téléphone;Adresse;Ville;Contenu;Poids_kg;Cod_tnd;Repère;Instructions";
  const file = Buffer.from(
    [
      HEADER,
      "Sami Test;20999101;1 Rue Test;alpha;Livres;1;;;",
      "Nour Test;20999102;2 Rue Test;bravo;Livres;1;;;",
    ].join("\r\n"),
    "utf8",
  );
  const send = (who: Who, over: Record<string, string> = {}, key: string = randomUUID()) => {
    const form = multipartForm(
      {
        service: "standard",
        parcel_type: "small",
        payment_mode: "cashPickup",
        pickup_address: "12 Rue de la Boutique Fictive",
        pickup_zone_id: ZONES.alpha,
        pickup_start_at: iso(NOON + 24 * 3_600_000),
        pickup_end_at: iso(NOON + 26 * 3_600_000),
        ...over,
      },
      [{ filename: "commandes.csv", type: "text/csv", bytes: file }],
    );
    return app.inject({
      method: "POST",
      url: "/v1/order-imports",
      payload: form.payload,
      headers: {
        ...form.headers,
        cookie: `session=${who.cookie}`,
        origin: ORIGIN,
        "idempotency-key": key,
      },
    }) as unknown as Promise<Res>;
  };

  it("T38: a retry reads the surcharges of an order still in the slot of the form, not of one staff moved", async () => {
    const m = await merchant();
    const company = await q("select company_id from core.company_members where account_id = $1", [
      m.id,
    ]);
    const actor = {
      accountId: company.rows[0].company_id,
      userId: m.id,
      role: "merchant",
    } as const;
    const night = iso(tunis("23:00", 1));
    await only("night");
    const kept = ok(await placeAs(m, await quoted(m.id, night), night), 201);
    const moved = ok(await placeAs(m, await quoted(m.id, night), night), 201);
    await q("update core.orders set pickup_slot_start = $2, surcharges = '[]' where id = $1", [
      moved.id,
      iso(tunis("10:00", 1)),
    ]);
    const repo = new OrderImportsRepo(appDb);
    expect(await repo.surchargesOfOrders(actor, [moved.id, kept.id], night)).toEqual([NIGHT]);
    expect(await repo.surchargesOfOrders(actor, [moved.id], night)).toBeNull();
  });

  it("T38: the night of an import is the one of its pickup slot", async () => {
    await only("night");
    const m = await merchant();
    const night = {
      pickup_start_at: iso(tunis("23:00", 1)),
      pickup_end_at: iso(tunis("23:00", 1) + 2 * 3_600_000),
    };
    const sent = ok(await send(m, night), 201);
    expect(sent.surcharges).toEqual([NIGHT]);
    expect(sent.lines.map((l: any) => l.status)).toEqual(["created", "created"]);
    for (const line of sent.lines) expect((await kept(line.order_id)).list).toEqual([NIGHT]);
    expect(ok(await send(m, { dry_run: "true" }), 201).surcharges).toEqual([]);
  });

  it("T38: the report names them, every line is priced with them, and a replay answers the same body", async () => {
    await only("rain", "demand");
    const m = await merchant();
    const dry = ok(await send(m, { dry_run: "true" }), 201);
    expect(dry.surcharges).toEqual([RAIN, DEMAND]);
    const key = randomUUID();
    const sent = ok(await send(m, {}, key), 201);
    expect(sent.surcharges).toEqual([RAIN, DEMAND]);
    expect(sent.total_millimes).toBe(dry.total_millimes);
    expect(sent.lines.map((l: any) => l.status)).toEqual(["created", "created"]);
    for (const line of sent.lines) {
      const order = ok(await call("GET", `/v1/orders/${line.order_id}`, { who: m }));
      expect(lineOf(order.lines)).toBe(2300);
    }
    await only();
    expect(ok(await send(m, {}, key), 201)).toEqual(sent);
    expect(ok(await call("GET", `/v1/order-imports/${sent.id}`, { who: m }))).toEqual(sent);
    expect(ok(await send(m, { dry_run: "true" }), 201).surcharges).toEqual([]);
  });
});

describe("FIN-02 R207 R602: the names on the order and on its invoice", () => {
  const NAMES = [
    { code: "night", millimes: 700 },
    { code: "rain", millimes: 1500 },
  ];
  const slotAtNight = () => iso(tunis("23:00", 1));
  const placed = async () => {
    clock = NOON;
    await only("night", "rain");
    const client = await person("individual");
    const quote = await quoted(client.id, slotAtNight());
    const order = ok(await placeAs(client, quote, slotAtNight()), 201);
    return { client, order, id: order.id as string };
  };
  const read = async (id: string, who: Who) => ok(await call("GET", `/v1/orders/${id}`, { who }));
  const invoiceOf = async (id: string, who: Who) => {
    await q("update core.parcels set status = 'handed_over' where order_id = $1", [id]);
    await q("update core.orders set status = 'delivered' where id = $1", [id]);
    const [row] = (await q("select id from gestion.invoices where source_order_id = $1", [id]))
      .rows;
    return ok(await call("GET", `/v1/invoices/${row.id as string}`, { who }));
  };

  it("R207 CMD-06: the order read names them, and gives its delivery window when scheduled", async () => {
    const { client, order, id } = await placed();
    expect(order.surcharges).toEqual([NIGHT, RAIN]);
    expect(await read(id, client)).toMatchObject({
      surcharges: [NIGHT, RAIN],
      delivery_slot: null,
    });
    const [listed] = ok(await call("GET", "/v1/orders", { who: client })).items;
    expect(listed).toMatchObject({ surcharges: [NIGHT, RAIN], delivery_slot: null });
    const slot = window(iso(clock + 48 * 3_600_000));
    await q(
      "update core.orders set service = 'scheduled', delivery_slot_start = $2, delivery_slot_end = $3 where id = $1",
      [id, slot.start_at, slot.end_at],
    );
    expect((await read(id, client)).delivery_slot).toEqual(slot);
  });

  it("CMD-06 R207: the slip of an order with surcharges and a delivery window downloads as a PDF", async () => {
    const { client, id } = await placed();
    const slot = window(iso(clock + 48 * 3_600_000));
    await q(
      "update core.orders set service = 'scheduled', delivery_slot_start = $2, delivery_slot_end = $3 where id = $1",
      [id, slot.start_at, slot.end_at],
    );
    expect(await read(id, client)).toMatchObject({
      surcharges: [NIGHT, RAIN],
      delivery_slot: slot,
    });
    for (const lang of ["fr", "ar", "en"]) {
      const res = (await call("GET", `/v1/orders/${id}/slip?lang=${lang}`, {
        who: client,
      })) as unknown as { statusCode: number; headers: Record<string, string>; rawPayload: Buffer };
      expect(res.statusCode, lang).toBe(200);
      expect(res.headers["content-type"]).toBe("application/pdf");
      expect(res.rawPayload.subarray(0, 5).toString()).toBe("%PDF-");
    }
  });

  it("FIN-02 R207 R602: the invoice of the order names them on its freight line, and they never change", async () => {
    const { client, order, id } = await placed();
    const invoice = await invoiceOf(id, client);
    expect(invoice.lines).toEqual([
      expect.objectContaining({
        kind: "freight",
        net_millimes: order.total_millimes,
        surcharges: NAMES,
      }),
    ]);
    expect(invoiceModel(invoice, "fr").table.rows).toHaveLength(3);
    await expectDbError(
      q("update gestion.invoice_lines set surcharges = null where order_id = $1", [id]),
      /never|R602/i,
    );
  });

  it("R602: an invoice issued before the names were kept reads [] and keeps one freight row", async () => {
    const { client, id } = await placed();
    await q("alter table gestion.invoice_lines disable trigger invoice_lines_surcharges");
    try {
      const invoice = await invoiceOf(id, client);
      expect(invoice.lines.map((l: any) => l.surcharges)).toEqual([[]]);
      expect(invoiceModel(invoice, "fr").table.rows).toHaveLength(1);
    } finally {
      await q("alter table gestion.invoice_lines enable trigger invoice_lines_surcharges");
    }
  });

  it("R204 R207: names that do not add up to the line are given nowhere", async () => {
    const { client, id } = await placed();
    await q("update core.orders set surcharges = $2::jsonb where id = $1", [
      id,
      JSON.stringify([NIGHT]),
    ]);
    expect((await read(id, client)).surcharges).toEqual([]);
    expect((await invoiceOf(id, client)).lines.map((l: any) => l.surcharges)).toEqual([[]]);
  });

  it("R602: the table takes names on a freight line only, and never an empty list", async () => {
    await q("alter table gestion.invoice_lines disable trigger invoice_lines_surcharges");
    try {
      for (const [kind, names] of [
        ["cancelFee", JSON.stringify(NAMES)],
        ["freight", "[]"],
        ["freight", "{}"],
        ["freight", "null"],
      ])
        await expectDbError(
          q(
            `insert into gestion.invoice_lines (invoice_id, order_id, tracking_number, kind, service, net_millimes, surcharges)
             select invoice_id, order_id, tracking_number, $1, service, net_millimes, $2::jsonb from gestion.invoice_lines limit 1`,
            [kind, names],
          ),
          /invoice_lines_surcharges/,
        );
    } finally {
      await q("alter table gestion.invoice_lines enable trigger invoice_lines_surcharges");
    }
  });
});

import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { SmsSender } from "../auth/sms.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { runRecipientSms } from "../orders/recipient-sms.ts";
import { runTrackingSms } from "../orders/tracking-sms.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { asApp, codeOf } from "./cash-seed.ts";
import { readyDriver } from "./driver-ready.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";
import { addPriceList, removePriceLists } from "./price-grid.ts";

// BO-04 DR06: editOrder (PATCH /v1/orders/{id}) over HTTP, against a real database and Redis: the preview and the apply, the grid of the day the
// order was created (R206), the replay, every refusal with nothing written, the rights of DR06, the audit entry (R805) and the SMS to a new
// recipient phone. All names and phones are fake.

const ORIGIN = "https://gofast.example";
const WEB = "https://app.gofast.example";

class CaptureSms extends SmsSender {
  sent: { phone: string; text: string }[] = [];
  override async send(phone: string, text: string): Promise<void> {
    this.sent.push({ phone, text });
  }
}

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let workerDb: Db;
let app: NestFastifyApplication;
const square = (lon: number, lat: number) =>
  `ST_Multi(ST_GeomFromText('POLYGON((${lon} ${lat}, ${lon + 0.1} ${lat}, ${lon + 0.1} ${lat + 0.1}, ${lon} ${lat + 0.1}, ${lon} ${lat}))', 4326))::geography`;
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const ZONES = { alpha: randomUUID(), bravo: randomUUID(), charlie: randomUUID() };
// Charlie is a third zone, with no price of its own: the grid is the default one for every zone (zone_id null).
const PIN = {
  from: { x: 10.05, y: 36.05 },
  to: { x: 10.15, y: 36.05 },
  other: { x: 10.25, y: 36.05 },
  outside: { x: 12.5, y: 33.1 },
};

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  workerDb = new Db(testDb.url("fastgo_worker"), 2);
  await q(
    `insert into core.zones (id, name, name_ar, name_en, governorate, area, active) values
       ($1, 'Alpha', 'ألفا', 'Alpha town', 'Tunis', ${square(10, 36)}, true),
       ($2, 'Bravo', 'برافو', 'Bravo town', 'Ariana', ${square(10.1, 36)}, true),
       ($3, 'Charlie', 'شارلي', 'Charlie town', 'Ben Arous', ${square(10.2, 36)}, true)`,
    [ZONES.alpha, ZONES.bravo, ZONES.charlie],
  );
  // a price that follows the weight, so a heavier parcel moves the total (the default settings charge nothing per kilogram)
  await q(
    "update core.pricing_settings set weight_per_kg_millimes = 1000, fragile_fee_millimes = 1500",
  );
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(auth, pricingOptions(deps), ordersOptions(deps));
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
  await workerDb?.close();
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
});

type Res = { statusCode: number; json: () => any; headers: Record<string, unknown> }; // eslint-disable-line @typescript-eslint/no-explicit-any
const call = (
  method: "GET" | "POST" | "PATCH",
  url: string,
  opts: { body?: unknown; cookie?: string; key?: string } = {},
): Promise<Res> =>
  app.inject({
    method,
    url,
    remoteAddress: "10.223.0.1",
    payload: opts.body as object | undefined,
    headers: {
      ...(opts.cookie ? { cookie: `session=${opts.cookie}`, origin: ORIGIN } : {}),
      ...(opts.key ? { "idempotency-key": opts.key } : {}),
    },
  }) as unknown as Promise<Res>;

let phoneSeq = 0;
type Who = { id: string; cookie: string; phone: string };
async function person(role: string): Promise<Who> {
  const customer = role === "individual" || role === "merchant";
  phoneSeq += 1;
  const phone = `+2162288${String(1000 + phoneSeq)}`;
  const id = (
    await q(
      `insert into core.accounts (kind, role, full_name, phone_e164, phone_verified_at) values ($1, $2, 'Test Edit', $3, ${customer ? "now()" : "null"}) returning id`,
      [role === "merchant" ? "merchant" : customer ? "customer" : "staff", role, phone],
    )
  ).rows[0].id as string;
  if (role === "merchant") {
    const company = (
      await q("insert into core.companies (legal_name) values ('Boutique Test Edit') returning id")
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

const hours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
const window = (a: number, b: number) => ({ start_at: hours(a), end_at: hours(b) });
const quoteOf = async (
  over: { weights?: number[]; to?: { x: number; y: number }; fragile?: boolean } = {},
) => {
  const res = await call("POST", "/v1/quotes", {
    body: {
      service: "standard",
      parcel_type: "small",
      parcels: (over.weights ?? [1000, 2000]).map((weight_g) => ({ weight_g })),
      fragile: over.fragile ?? false,
      departure: { text: "12 Rue Test Edit", pin: PIN.from },
      arrival: { text: "34 Avenue Test Edit", pin: over.to ?? PIN.to },
    },
  });
  expect(res.statusCode).toBe(201);
  return res.json() as { id: string; total_millimes: number };
};

/** A confirmed order of a customer, placed by staff (BO-04): two parcels, pickup in Alpha, delivery in Bravo. */
async function newOrder(opts: { merchant?: boolean; cod?: number[] } = {}) {
  const staff = await person("agent");
  const client = await person(opts.merchant ? "merchant" : "individual");
  const quote = await quoteOf();
  const res = await call("POST", "/v1/orders", {
    cookie: staff.cookie,
    key: randomUUID(),
    body: {
      quote_id: quote.id,
      accepted_total_millimes: quote.total_millimes,
      customer_id: client.id,
      sender: {
        name: "Expediteur Test Edit",
        phone: client.phone,
        address: { text: "12 Rue Test Edit", pin: PIN.from },
        slot: window(24, 26),
      },
      recipient: {
        name: "Destinataire Test Edit",
        phone: "+21620888001",
        address: { text: "34 Avenue Test Edit", landmark: "pres de la poste", pin: PIN.to },
        instructions: "Sonner une fois",
        sms_locale: "fr",
      },
      parcel: {
        type: "small",
        parcels: [{ weight_g: 1000 }, { weight_g: 2000 }],
        content: "Documents",
        fragile: false,
        packaging: false,
        ...(opts.cod ? { cod_millimes: opts.cod } : {}),
      },
      service: { code: "standard" },
      payment_mode: "cashPickup",
      terms_accepted: true,
    },
  });
  expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
  return { id: res.json().id as string, total: quote.total_millimes, staff, client };
}

const edit = (who: Who, id: string, body: unknown) =>
  call("PATCH", `/v1/orders/${id}`, { body, cookie: who.cookie });

/** Everything an edit may write, to prove a refusal or a preview wrote nothing. */
async function snapshot(id: string): Promise<string> {
  const order = (
    await q(
      `select o.status, o.service, o.total_millimes, o.lines, o.null_lines, o.price_list_valid_from, o.departure_zone_id, o.arrival_zone_id,
              o.address_unconfirmed, o.sender_name, o.pickup_slot_start, o.pickup_slot_end, o.delivery_slot_start, o.delivery_instructions,
              o.content, o.fragile, o.packaging, o.declared_value_millimes, o.pickup_address_id, o.recipient_id, o.recipient_locale, o.updated_at
         from core.orders o where o.id = $1`,
      [id],
    )
  ).rows[0];
  const parcels = (
    await q(
      "select position, size, weight_declared_g, proof_level, cod_millimes from core.parcels where order_id = $1 order by position",
      [id],
    )
  ).rows;
  const counts = (
    await q(
      `select (select count(*) from core.addresses) as a, (select count(*) from core.recipients) as r,
              (select count(*) from core.outbox) as o, (select count(*) from gestion.audit_events where entity_id = $1::text) as e,
              (select count(*) from core.status_events where order_id = $1::uuid) as s`,
      [id],
    )
  ).rows[0];
  return JSON.stringify({ order, parcels, counts });
}

const refused = async (
  who: Who,
  id: string,
  body: unknown,
  status: number,
  fields: { name: string; reason: string }[],
) => {
  const before = await snapshot(id);
  const res = await edit(who, id, body);
  expect(res.statusCode).toBe(status);
  expect(res.json().error.fields).toEqual(fields);
  expect(await snapshot(id)).toBe(before);
};

describe("BO-04 DR06 editOrder: preview, apply and replay", () => {
  it("DR06 editOrder: the preview shows the new price and the changed fields, and writes nothing", async () => {
    const { id, total, staff } = await newOrder();
    const before = await snapshot(id);
    const res = await edit(staff, id, {
      accepted_total_millimes: null,
      sender: { name: "Nouveau Nom" },
      parcel: { parcels: [{ weight_g: 6000 }, { weight_g: 2000 }] },
    });
    expect(res.statusCode).toBe(200);
    const heavier = await quoteOf({ weights: [6000, 2000] });
    expect(res.json()).toMatchObject({
      applied: false,
      changed: ["parcel.parcels", "sender.name"],
      previous_total_millimes: total,
      total_millimes: heavier.total_millimes,
      address_unconfirmed: false,
    });
    expect(res.json().total_millimes).toBeGreaterThan(total);
    expect(await snapshot(id)).toBe(before);
  });

  it("DR06 editOrder: the accepted total writes the whole change in one go, the status does not move, the address-book rows stay as they were", async () => {
    const { id, staff } = await newOrder();
    const old = (
      await q(
        `select o.pickup_address_id, o.recipient_id, r.address_id from core.orders o join core.recipients r on r.id = o.recipient_id where o.id = $1`,
        [id],
      )
    ).rows[0];
    const body = {
      sender: { name: "Nouveau Nom" },
      recipient: {
        name: "Nouveau Destinataire",
        address: { text: "7 Rue Charlie", landmark: "en face du cafe", pin: PIN.other },
        instructions: "Laisser au gardien",
      },
      parcel: {
        content: "Livres",
        fragile: true,
        declared_value_millimes: 50_000,
        parcels: [{ weight_g: 6000 }, { weight_g: 2000 }],
      },
    };
    const preview = await edit(staff, id, { accepted_total_millimes: null, ...body });
    expect(preview.statusCode, JSON.stringify(preview.json())).toBe(200);
    const shown = preview.json();
    const res = await edit(staff, id, { accepted_total_millimes: shown.total_millimes, ...body });
    expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
    expect(res.json()).toMatchObject({ applied: true, total_millimes: shown.total_millimes });
    expect(res.json().changed).toEqual([
      "parcel.content",
      "parcel.declared_value_millimes",
      "parcel.fragile",
      "parcel.parcels",
      "recipient.address",
      "recipient.instructions",
      "recipient.name",
      "sender.name",
    ]);
    const o = (
      await q(
        `select o.status, o.total_millimes, o.sender_name, o.content, o.fragile, o.declared_value_millimes, o.delivery_instructions,
                o.arrival_zone_id, o.departure_zone_id, o.address_unconfirmed, o.pickup_address_id, o.recipient_id, o.recipient_locale,
                core.lines_total(o.lines) as lines_total, r.name as r_name, r.phone_e164 as r_phone, r.archived_at is not null as r_archived,
                a.line as a_line, a.landmark as a_landmark, a.zone_id as a_zone, a.archived_at is not null as a_archived,
                public.ST_X(a.location::public.geometry) as a_x
           from core.orders o join core.recipients r on r.id = o.recipient_id join core.addresses a on a.id = r.address_id where o.id = $1`,
        [id],
      )
    ).rows[0];
    expect(o).toMatchObject({
      status: "confirmed",
      total_millimes: String(shown.total_millimes),
      lines_total: String(shown.total_millimes),
      sender_name: "Nouveau Nom",
      content: "Livres",
      fragile: true,
      declared_value_millimes: "50000",
      delivery_instructions: "Laisser au gardien",
      arrival_zone_id: ZONES.charlie,
      departure_zone_id: ZONES.alpha,
      address_unconfirmed: false,
      recipient_locale: "fr",
      r_name: "Nouveau Destinataire",
      r_phone: "+21620888001",
      r_archived: true,
      a_line: "7 Rue Charlie",
      a_landmark: "en face du cafe",
      a_zone: ZONES.charlie,
      a_archived: true,
    });
    expect(Number(o.a_x)).toBeCloseTo(PIN.other.x, 9);
    expect(o.pickup_address_id).toBe(old.pickup_address_id);
    expect(o.recipient_id).not.toBe(old.recipient_id);
    // the rows the order had are untouched
    const kept = (
      await q(
        "select r.name, a.line, a.landmark from core.recipients r join core.addresses a on a.id = r.address_id where r.id = $1",
        [old.recipient_id],
      )
    ).rows[0];
    expect(kept).toEqual({
      name: "Destinataire Test Edit",
      line: "34 Avenue Test Edit",
      landmark: "pres de la poste",
    });
    const parcels = (
      await q(
        "select weight_declared_g, size from core.parcels where order_id = $1 order by position",
        [id],
      )
    ).rows;
    expect(parcels).toEqual([
      { weight_declared_g: 6000, size: "small" },
      { weight_declared_g: 2000, size: "small" },
    ]);
    // the staff reads the new values
    const detail = (await call("GET", `/v1/orders/${id}`, { cookie: staff.cookie })).json();
    expect(detail).toMatchObject({
      total_millimes: shown.total_millimes,
      recipient: { name: "Nouveau Destinataire", address: "7 Rue Charlie" },
    });
  });

  it("DR06 editOrder: priced with the grid of the day the order was created (R206), the settings of today", async () => {
    const { id, staff } = await newOrder();
    const sameOnTheOldGrid = await quoteOf({ weights: [5000, 2000] });
    const grid = await addPriceList(q, [{ service: "standard", millimes: 99000 }]);
    try {
      const today = await quoteOf({ weights: [5000, 2000] });
      expect(today.total_millimes).not.toBe(sameOnTheOldGrid.total_millimes); // the new grid is in force for a new quote
      const res = await edit(staff, id, {
        accepted_total_millimes: null,
        parcel: { parcels: [{ weight_g: 5000 }, { weight_g: 2000 }] },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().total_millimes).toBe(sameOnTheOldGrid.total_millimes);
    } finally {
      await removePriceLists(q, [grid]);
    }
  });

  it("DR06 editOrder: replay by state: the same body again changes nothing, answers 200 with changed empty, writes no second audit entry", async () => {
    const { id, staff } = await newOrder();
    const body = { sender: { name: "Nom Rejoue" }, recipient: { instructions: "Etage 2" } };
    const shown = (await edit(staff, id, { accepted_total_millimes: null, ...body })).json();
    const first = await edit(staff, id, { accepted_total_millimes: shown.total_millimes, ...body });
    expect(first.json()).toMatchObject({
      applied: true,
      changed: ["recipient.instructions", "sender.name"],
    });
    const before = await snapshot(id);
    for (const accepted of [shown.total_millimes, null]) {
      const again = await edit(staff, id, { accepted_total_millimes: accepted, ...body });
      expect(again.statusCode).toBe(200);
      expect(again.json()).toMatchObject({
        applied: accepted !== null,
        changed: [],
        previous_total_millimes: shown.total_millimes,
        total_millimes: shown.total_millimes,
      });
    }
    expect(await snapshot(id)).toBe(before);
    expect(
      Number(
        (
          await q(
            "select count(*) as n from gestion.audit_events where entity_id = $1::text and action = 'order.edit'",
            [id],
          )
        ).rows[0].n,
      ),
    ).toBe(1);
  });

  it("DR06 editOrder: an edit moves nothing it should not: the customer, the sender phone, the payment mode, the COD, the parcel count", async () => {
    const { id, staff } = await newOrder();
    const fixed =
      "select owner_account_id, sender_phone, payment_mode, freight_payer, created_at, tracking_number, status from core.orders where id = $1";
    const before = (await q(fixed, [id])).rows[0];
    const res = await edit(staff, id, { accepted_total_millimes: null, sender: { name: "Autre" } });
    expect(res.statusCode).toBe(200);
    const shown = res.json();
    await edit(staff, id, {
      accepted_total_millimes: shown.total_millimes,
      sender: { name: "Autre" },
    });
    expect((await q(fixed, [id])).rows[0]).toEqual(before);
    expect(
      Number(
        (await q("select count(*) as n from core.parcels where order_id = $1", [id])).rows[0].n,
      ),
    ).toBe(2);
  });
});

describe("BO-04 DR06 editOrder: round 1 (contract of #333)", () => {
  it("DR06 editOrder: no price input changes: the stored lines, total and grid date stay, even when the grid moved since", async () => {
    const { id, total, staff } = await newOrder();
    const stored = async () =>
      (
        await q(
          "select total_millimes, lines, price_list_valid_from from core.orders where id = $1",
          [id],
        )
      ).rows[0];
    const before = await stored();
    const grid = await addPriceList(q, [{ service: "standard", millimes: 99000 }]);
    try {
      const body = {
        sender: { name: "Autre Nom" },
        parcel: { content: "Livres" },
        recipient: {
          address: { text: "34 Avenue Test Edit", landmark: "autre repere", pin: PIN.to },
        },
      };
      const shown = (await edit(staff, id, { accepted_total_millimes: null, ...body })).json();
      expect(shown).toMatchObject({
        applied: false,
        changed: ["parcel.content", "recipient.address", "sender.name"],
        previous_total_millimes: total,
        total_millimes: total,
      });
      expect(shown.lines).toEqual(before.lines);
      // the total of a re-pricing is not accepted: the total to accept is the stored one
      await refused(staff, id, { accepted_total_millimes: total + 1000, ...body }, 422, [
        { name: "accepted_total_millimes", reason: "quoteChanged" },
      ]);
      const done = await edit(staff, id, { accepted_total_millimes: total, ...body });
      expect(done.json()).toMatchObject({ applied: true, total_millimes: total });
      expect(await stored()).toEqual(before);
    } finally {
      await removePriceLists(q, [grid]);
    }
  });

  it("DR06 editOrder: a service that leaves scheduled clears the stored delivery slot", async () => {
    const { id, staff } = await newOrder();
    await q(
      "update core.orders set service = 'scheduled', delivery_slot_start = $2, delivery_slot_end = $3 where id = $1",
      [id, hours(30), hours(32)],
    );
    const body = { service: { code: "standard" } };
    const shown = (await edit(staff, id, { accepted_total_millimes: null, ...body })).json();
    expect(shown.changed).toEqual(["service.code"]);
    const res = await edit(staff, id, { accepted_total_millimes: shown.total_millimes, ...body });
    expect(res.statusCode).toBe(200);
    expect(
      (
        await q(
          "select service, delivery_slot_start, delivery_slot_end from core.orders where id = $1",
          [id],
        )
      ).rows[0],
    ).toEqual({ service: "standard", delivery_slot_start: null, delivery_slot_end: null });
  });

  it("DR06 editOrder: recipient.sms_locale replaces the stored language, also one the recipient picked, and is listed in changed", async () => {
    const { id, total, staff } = await newOrder();
    await q("update core.orders set recipient_locale = 'ar' where id = $1", [id]);
    const body = { recipient: { sms_locale: "fr" } };
    const shown = (await edit(staff, id, { accepted_total_millimes: null, ...body })).json();
    expect(shown).toMatchObject({ applied: false, changed: ["recipient.sms_locale"] });
    await edit(staff, id, { accepted_total_millimes: total, ...body });
    expect(
      (await q("select recipient_locale from core.orders where id = $1", [id])).rows[0]
        .recipient_locale,
    ).toBe("fr");
  });

  it("DR06 editOrder: a body that changes nothing with a null total answers applied false and changed empty", async () => {
    const { id, total, staff } = await newOrder();
    const before = await snapshot(id);
    const res = await edit(staff, id, {
      accepted_total_millimes: null,
      sender: { name: "Expediteur Test Edit" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      applied: false,
      changed: [],
      previous_total_millimes: total,
      total_millimes: total,
    });
    expect(await snapshot(id)).toBe(before);
  });

  it("DR06 editOrder: tooHeavy on parcel.parcels.<i>.weight_g, as the quote", async () => {
    const { id, staff } = await newOrder();
    await refused(
      staff,
      id,
      {
        accepted_total_millimes: null,
        parcel: { parcels: [{ weight_g: 1000 }, { weight_g: 9_000_000 }] },
      },
      422,
      [{ name: "parcel.parcels.1.weight_g", reason: "tooHeavy" }],
    );
  });
});

describe("FE-03 editOrder: the weight limit of a parcel type", () => {
  it("FE-03: a limit approved after the order refuses a changed weight or type, not another field with the same weights", async () => {
    const { id, staff } = await newOrder();
    const limit = (column: string, v: number | null) =>
      q(`update core.pricing_settings set ${column} = $1`, [v]);
    await limit("parcel_small_max_weight_g", 1500);
    await limit("parcel_document_max_weight_g", 500);
    try {
      const weights = [{ weight_g: 1000 }, { weight_g: 2000 }];
      const same = await edit(staff, id, {
        accepted_total_millimes: null,
        sender: { name: "Nouveau Nom" },
        parcel: { parcels: weights },
      });
      expect(same.statusCode, JSON.stringify(same.json())).toBe(200);
      const tooHeavy = (i: number) => ({
        name: `parcel.parcels.${i}.weight_g`,
        reason: "tooHeavy",
      });
      await refused(
        staff,
        id,
        {
          accepted_total_millimes: null,
          parcel: { parcels: [{ weight_g: 1600 }, { weight_g: 2000 }] },
        },
        422,
        [tooHeavy(0)],
      );
      await refused(
        staff,
        id,
        { accepted_total_millimes: null, parcel: { type: "document" } },
        422,
        [tooHeavy(0), tooHeavy(1)],
      );
    } finally {
      await limit("parcel_small_max_weight_g", null);
      await limit("parcel_document_max_weight_g", null);
    }
  });
});

describe("BO-04 DR06 editOrder: refusals, with nothing written", () => {
  it.each([
    "assigned",
    "pickup_failed",
    "picked_up",
    "in_transit",
    "delivered",
    "partially_delivered",
    "returned",
    "canceled",
    "lost",
  ])("DR06 editOrder: notEditable when the order is %s (409 on status)", async (status) => {
    const { id, staff } = await newOrder();
    if (status === "canceled")
      await call("POST", `/v1/orders/${id}/cancel`, {
        body: { accepted_fee: "none" },
        cookie: staff.cookie,
      });
    else await q("update core.orders set status = $2 where id = $1", [id, status]);
    await refused(staff, id, { accepted_total_millimes: null, sender: { name: "X" } }, 409, [
      { name: "status", reason: "notEditable" },
    ]);
  });

  it.each(["received", "confirmed"])(
    "DR06 editOrder: an order that is %s can be edited (RV-01: the editable states)",
    async (status) => {
      const { id, staff } = await newOrder();
      await q("update core.orders set status = $2 where id = $1", [id, status]);
      const res = await edit(staff, id, { accepted_total_millimes: null, sender: { name: "X" } });
      expect(res.statusCode).toBe(200);
    },
  );

  it.each(["proposed", "accepted", "arrived"])(
    "DR06 editOrder: missionOpen when the pickup mission is %s (409 on status)",
    async (status) => {
      const { id, staff } = await newOrder();
      await q(
        `insert into core.missions (order_id, kind, status, accepted_at, arrived_at) values ($1, 'pickup', $2, '2000-01-01T00:00:00Z', ${status === "arrived" ? "now()" : "null"})`,
        [id, status],
      );
      await refused(staff, id, { accepted_total_millimes: null, sender: { name: "X" } }, 409, [
        { name: "status", reason: "missionOpen" },
      ]);
    },
  );

  it("DR06 editOrder: a pickup mission that ended (the driver was taken back) does not block the edit", async () => {
    const { id, staff } = await newOrder();
    await q(
      `insert into core.missions (order_id, kind, status, end_reason, finished_at, accepted_at) values ($1, 'pickup', 'finished', 'driverRemoved', now(), '2000-01-01T00:00:00Z')`,
      [id],
    );
    expect(
      (await edit(staff, id, { accepted_total_millimes: null, sender: { name: "X" } })).statusCode,
    ).toBe(200);
  });

  it("DR06 editOrder: quoteChanged on accepted_total_millimes when it is not the total of now", async () => {
    const { id, staff } = await newOrder();
    const body = {
      sender: { name: "X" },
      parcel: { parcels: [{ weight_g: 6000 }, { weight_g: 2000 }] },
    };
    const shown = (await edit(staff, id, { accepted_total_millimes: null, ...body })).json();
    await refused(
      staff,
      id,
      { accepted_total_millimes: shown.total_millimes - 1000, ...body },
      422,
      [{ name: "accepted_total_millimes", reason: "quoteChanged" }],
    );
    // a total accepted for another change is refused too (RV-05)
    await refused(
      staff,
      id,
      { accepted_total_millimes: shown.total_millimes, sender: { name: "X" } },
      422,
      [{ name: "accepted_total_millimes", reason: "quoteChanged" }],
    );
  });

  it("DR06 editOrder: codAboveCeiling on accepted_total_millimes when the COD plus the price of now passes the ceiling; nothing written", async () => {
    const { id, total, staff } = await newOrder({ merchant: true, cod: [0, 500_000] });
    const body = { parcel: { fragile: true } };
    try {
      // the price of now with the fragile fee, read with a ceiling that lets it through
      const shown = (await edit(staff, id, { accepted_total_millimes: null, ...body })).json();
      expect(shown.total_millimes).toBeGreaterThan(total);
      // the cash of the order (COD + price) is exactly the ceiling: allowed; one millime less of ceiling: refused, in the preview and with the total sent
      await q("update core.pricing_settings set cash_ceiling_b2b_millimes = $1", [
        shown.total_millimes + 500_000 - 1,
      ]);
      await refused(staff, id, { accepted_total_millimes: null, ...body }, 422, [
        { name: "accepted_total_millimes", reason: "codAboveCeiling" },
      ]);
      await refused(staff, id, { accepted_total_millimes: shown.total_millimes, ...body }, 422, [
        { name: "accepted_total_millimes", reason: "codAboveCeiling" },
      ]);
      await q("update core.pricing_settings set cash_ceiling_b2b_millimes = $1", [
        shown.total_millimes + 500_000,
      ]);
      const ok = await edit(staff, id, { accepted_total_millimes: shown.total_millimes, ...body });
      expect([ok.statusCode, ok.json().applied]).toEqual([200, true]);
    } finally {
      await q("update core.pricing_settings set cash_ceiling_b2b_millimes = 1000000");
    }
  });

  it("DR06 editOrder: outOfZone on recipient.address and addressUnconfirmed on sender.address (R201)", async () => {
    const { id, staff } = await newOrder();
    await refused(
      staff,
      id,
      { accepted_total_millimes: null, recipient: { address: { text: "Loin", pin: PIN.outside } } },
      422,
      [{ name: "recipient.address", reason: "outOfZone" }],
    );
    await refused(
      staff,
      id,
      { accepted_total_millimes: null, sender: { address: { text: "Sans repere" } } },
      422,
      [{ name: "sender.address", reason: "addressUnconfirmed" }],
    );
  });

  it("DR06 editOrder: slotInvalid on sender.slot and on service.slot", async () => {
    // The order's own grid has a price for `scheduled` (R206: an edit re-prices on it, never on a grid added later).
    await addPriceList(q, [{ service: "scheduled", millimes: 8000 }]);
    const { id, staff } = await newOrder();
    await refused(
      staff,
      id,
      { accepted_total_millimes: null, sender: { slot: window(-5, -3) } },
      422,
      [{ name: "sender.slot", reason: "slotInvalid" }],
    );
    await refused(
      staff,
      id,
      { accepted_total_millimes: null, service: { code: "scheduled" } },
      422,
      [{ name: "service.slot", reason: "slotInvalid" }],
    );
    // a scheduled order with its window is accepted
    const ok = await edit(staff, id, {
      accepted_total_millimes: null,
      service: { code: "scheduled", slot: window(30, 32) },
    });
    expect(ok.statusCode, JSON.stringify(ok.json())).toBe(200);
  });

  it("DR06 editOrder: parcelCountChanged on parcel.parcels", async () => {
    const { id, staff } = await newOrder();
    await refused(
      staff,
      id,
      { accepted_total_millimes: null, parcel: { parcels: [{ weight_g: 1000 }] } },
      422,
      [{ name: "parcel.parcels", reason: "parcelCountChanged" }],
    );
  });

  it("DR06 editOrder: an unknown order, and the order of nobody who may edit, are 404; a body with a field outside the contract is 400", async () => {
    const { id, staff } = await newOrder();
    expect((await edit(staff, randomUUID(), { accepted_total_millimes: null })).statusCode).toBe(
      404,
    );
    expect(
      (await edit(staff, id, { accepted_total_millimes: null, payment_mode: "cashDelivery" }))
        .statusCode,
    ).toBe(400);
    expect((await edit(staff, id, {})).statusCode).toBe(400);
  });

  it("RV-22 DR06 editOrder: a text with half an emoji (a lone surrogate) is 400 on its field, applied or preview, and nothing is written (#567)", async () => {
    const { id, staff } = await newOrder();
    const HALF = "a\ud83d";
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ sender: { name: HALF } }, "sender.name"],
      [{ recipient: { name: HALF } }, "recipient.name"],
      [{ recipient: { instructions: HALF } }, "recipient.instructions"],
      [{ parcel: { content: HALF } }, "parcel.content"],
    ];
    const { total_millimes: total } = (
      await edit(staff, id, { accepted_total_millimes: null, sender: { name: "Nom Test" } })
    ).json();
    for (const accepted of [null, total])
      for (const [body, name] of cases)
        await refused(staff, id, { accepted_total_millimes: accepted, ...body }, 400, [
          { name, reason: "invalid" },
        ]);
    const whole = { accepted_total_millimes: total, sender: { name: "Nom 😀" } };
    expect((await edit(staff, id, whole)).json()).toMatchObject({ applied: true });
  });
});

describe("BO-04 DR06 editOrder: who may edit (the rights matrix)", () => {
  it.each(["agent", "operations", "logistics", "admin"])(
    "DR06 editOrder: %s edits (200)",
    async (role) => {
      const { id } = await newOrder();
      const who = await person(role);
      const res = await edit(who, id, {
        accepted_total_millimes: null,
        sender: { name: `Par ${role}` },
      });
      expect(res.statusCode).toBe(200);
      const shown = res.json();
      const done = await edit(who, id, {
        accepted_total_millimes: shown.total_millimes,
        sender: { name: `Par ${role}` },
      });
      expect(done.json()).toMatchObject({ applied: true, changed: ["sender.name"] });
      expect(
        (await q("select sender_name from core.orders where id = $1", [id])).rows[0].sender_name,
      ).toBe(`Par ${role}`);
    },
  );

  it.each([
    "customer_service",
    "accountant",
    "management",
    "cashier",
    "driver",
    "individual",
    "merchant",
  ])("DR06 editOrder: %s is refused (403) and nothing is written", async (role) => {
    const { id } = await newOrder();
    const who = await person(role);
    const before = await snapshot(id);
    const res = await edit(who, id, { accepted_total_millimes: null, sender: { name: "Pirate" } });
    expect(res.statusCode).toBe(403);
    expect(await snapshot(id)).toBe(before);
  });

  it("DR06 editOrder: the owner of the order is refused too (403): a customer never edits", async () => {
    const { id, client } = await newOrder();
    expect(
      (await edit(client, id, { accepted_total_millimes: null, sender: { name: "Moi" } }))
        .statusCode,
    ).toBe(403);
  });

  it("DR06 editOrder: no session is 401", async () => {
    const { id } = await newOrder();
    expect(
      (await call("PATCH", `/v1/orders/${id}`, { body: { accepted_total_millimes: null } }))
        .statusCode,
    ).toBe(401);
  });
});

describe("BO-04 DR06 editOrder: the audit trail (R805) and the SMS (R903)", () => {
  it("DR06 editOrder: a written edit leaves one audit entry with the field names and both totals, and no personal value", async () => {
    const { id, total, staff } = await newOrder();
    const body = { sender: { name: "Nom Tres Personnel" }, recipient: { phone: "+21620888777" } };
    const shown = (await edit(staff, id, { accepted_total_millimes: null, ...body })).json();
    await edit(staff, id, { accepted_total_millimes: shown.total_millimes, ...body });
    const rows = (
      await q(
        "select actor_id, actor_role, action, entity, details from gestion.audit_events where entity_id = $1::text and action = 'order.edit'",
        [id],
      )
    ).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_id: staff.id, actor_role: "agent", entity: "order" });
    expect(rows[0].details).toEqual({
      changed: ["recipient.phone", "sender.name"],
      previous_total_millimes: total,
      total_millimes: shown.total_millimes,
    });
    expect(JSON.stringify(rows[0])).not.toContain("Personnel");
    expect(JSON.stringify(rows[0])).not.toContain("888777");
    // a preview leaves no entry
    await edit(staff, id, { accepted_total_millimes: null, sender: { name: "Autre Nom" } });
    expect(
      Number(
        (
          await q(
            "select count(*) as n from gestion.audit_events where entity_id = $1::text and action = 'order.edit'",
            [id],
          )
        ).rows[0].n,
      ),
    ).toBe(1);
  });

  it("DR06 editOrder: a new recipient phone gets the creation SMS again, in the stored language or the one sent; the same phone gets none", async () => {
    const { id, staff } = await newOrder();
    const sms = new CaptureSms();
    const drain = async () => {
      for (let i = 0; i < 20 && (await runTrackingSms(workerDb, sms, WEB)) > 0; i += 1);
    };
    await drain(); // the SMS of the creation
    sms.sent.length = 0;
    // the same phone, another name: no SMS
    const same = { recipient: { name: "Autre Nom", phone: "+21620888001" } };
    const s1 = (await edit(staff, id, { accepted_total_millimes: null, ...same })).json();
    await edit(staff, id, { accepted_total_millimes: s1.total_millimes, ...same });
    await drain();
    expect(sms.sent).toEqual([]);
    // a new phone: one SMS to it, with the tracking number and a link, and none to the old one
    const next = { recipient: { phone: "+21620888555", sms_locale: "en" } };
    const s2 = (await edit(staff, id, { accepted_total_millimes: null, ...next })).json();
    expect(s2.changed).toEqual(["recipient.phone", "recipient.sms_locale"]);
    await edit(staff, id, { accepted_total_millimes: s2.total_millimes, ...next });
    await drain();
    const tracking = (await q("select tracking_number from core.orders where id = $1", [id]))
      .rows[0].tracking_number as string;
    expect(sms.sent).toHaveLength(1);
    expect(sms.sent[0]!.phone).toBe("+21620888555");
    expect(sms.sent[0]!.text).toContain(tracking);
    expect(sms.sent[0]!.text).toMatch(/https:\/\/app\.gofast\.example\/en\/d\/[A-Za-z0-9_-]{22}/);
    expect(
      (await q("select recipient_locale from core.orders where id = $1", [id])).rows[0]
        .recipient_locale,
    ).toBe("en");
    // a preview sends nothing
    sms.sent.length = 0;
    await edit(staff, id, { accepted_total_millimes: null, recipient: { phone: "+21620888666" } });
    await drain();
    expect(sms.sent).toEqual([]);
  });

  it("DR06 editOrder: a new recipient phone stops the old link (404 as an unknown one), erases the shared position and sends a new link", async () => {
    const { id, staff } = await newOrder();
    const sms = new CaptureSms();
    const drain = async () => {
      for (let i = 0; i < 20 && (await runTrackingSms(workerDb, sms, WEB)) > 0; i += 1);
    };
    await drain();
    const oldToken = /\/d\/([A-Za-z0-9_-]{22})/.exec(sms.sent[0]!.text)![1]!;
    expect((await call("GET", `/v1/recipient-links/${oldToken}`)).statusCode).toBe(200);
    await q(
      "insert into core.recipient_positions (order_id, lat, lng, accuracy_m, shared_at) values ($1, 36.05, 10.15, 20, now())",
      [id],
    );
    // a change that is not the phone leaves the link and the position alone
    const calm = { recipient: { name: "Autre Nom" } };
    const c = (await edit(staff, id, { accepted_total_millimes: null, ...calm })).json();
    await edit(staff, id, { accepted_total_millimes: c.total_millimes, ...calm });
    expect((await call("GET", `/v1/recipient-links/${oldToken}`)).statusCode).toBe(200);
    expect(
      Number(
        (await q("select count(*) as n from core.recipient_positions where order_id = $1", [id]))
          .rows[0].n,
      ),
    ).toBe(1);
    sms.sent.length = 0;
    const next = { recipient: { phone: "+21620888444" } };
    const s = (await edit(staff, id, { accepted_total_millimes: null, ...next })).json();
    await edit(staff, id, { accepted_total_millimes: s.total_millimes, ...next });
    expect((await call("GET", `/v1/recipient-links/${oldToken}`)).statusCode).toBe(404);
    expect(
      Number(
        (await q("select count(*) as n from core.recipient_positions where order_id = $1", [id]))
          .rows[0].n,
      ),
    ).toBe(0);
    await drain();
    expect(sms.sent).toHaveLength(1);
    expect(sms.sent[0]!.phone).toBe("+21620888444");
    const newToken = /\/d\/([A-Za-z0-9_-]{22})/.exec(sms.sent[0]!.text)![1]!;
    expect(newToken).not.toBe(oldToken);
    expect((await call("GET", `/v1/recipient-links/${newToken}`)).statusCode).toBe(200);
    expect((await call("GET", `/v1/recipient-links/${oldToken}`)).statusCode).toBe(404);
  });
});

// ---- round 1 of #334: the database holds the guard itself (RV-01, RV-04, RV-21) ----------------------------------------------------------

/** The arguments of core.edit_order that change nothing but the sender name: read from the stored order, as the API merges them. */
async function directArgs(id: string, name = "Direct Edit") {
  const f = (
    await q(
      `select jsonb_build_object('service', o.service, 'sender_name', $2::text, 'pickup_slot_start', o.pickup_slot_start,
                'pickup_slot_end', o.pickup_slot_end, 'delivery_slot_start', o.delivery_slot_start, 'delivery_slot_end', o.delivery_slot_end,
                'departure_zone_id', o.departure_zone_id, 'arrival_zone_id', o.arrival_zone_id, 'address_unconfirmed', o.address_unconfirmed,
                'delivery_instructions', o.delivery_instructions, 'content', o.content, 'fragile', o.fragile, 'packaging', o.packaging,
                'declared_value_millimes', o.declared_value_millimes) as f
         from core.orders o where o.id = $1`,
      [id, name],
    )
  ).rows[0].f as unknown;
  const parcels = (
    await q(
      `select coalesce(jsonb_agg(jsonb_build_object('size', size, 'weight_g', weight_declared_g, 'proof_level', proof_level) order by position), '[]') as p
         from core.parcels where order_id = $1`,
      [id],
    )
  ).rows[0].p as unknown;
  return [JSON.stringify(f), JSON.stringify(parcels)] as const;
}
const callEdit = async (who: { id: string; role: string }, id: string, name?: string) => {
  const [fields, parcels] = await directArgs(id, name);
  return asApp(
    testDb,
    { user: who.id, role: who.role },
    "select core.edit_order($1::uuid, now(), $2::jsonb, null, $3::jsonb, null, null, null)",
    [id, fields, parcels],
  );
};
const codeOfEdit = (who: { id: string; role: string }, id: string) => codeOf(callEdit(who, id));

describe("BO-04 DR06 editOrder: the definer re-checks the state and the missions under its own lock (RV-01, RV-04)", () => {
  it("DR06 editOrder: core.edit_order on a received or confirmed order with no open mission writes the order", async () => {
    for (const status of ["received", "confirmed"]) {
      const { id, staff } = await newOrder();
      await q("update core.orders set status = $2 where id = $1", [id, status]);
      expect(await codeOfEdit({ id: staff.id, role: "agent" }, id)).toBe("ok");
      expect(
        (await q("select sender_name from core.orders where id = $1", [id])).rows[0].sender_name,
      ).toBe("Direct Edit");
    }
  });

  it("DR06 T29: core.edit_order as logistics on a received order raises 42501 and writes nothing; confirmed, it writes", async () => {
    const { id, staff } = await newOrder();
    await q("update core.orders set status = 'received' where id = $1", [id]);
    const logistics = await person("logistics");
    const before = await snapshot(id);
    expect(await codeOfEdit({ id: logistics.id, role: "logistics" }, id)).toBe("42501");
    // The STORED role decides: a session that claims agent for a logistics account is refused too.
    expect(await codeOfEdit({ id: logistics.id, role: "agent" }, id)).toBe("42501");
    expect(await snapshot(id)).toBe(before);
    expect(await codeOfEdit({ id: staff.id, role: "agent" }, id)).toBe("ok");
    await q("update core.orders set status = 'confirmed' where id = $1", [id]);
    expect(await codeOfEdit({ id: logistics.id, role: "logistics" }, id)).toBe("ok");
  });

  it.each([
    "assigned",
    "pickup_failed",
    "picked_up",
    "in_transit",
    "delivered",
    "partially_delivered",
    "returned",
    "canceled",
    "lost",
  ])(
    "DR06 editOrder: core.edit_order called directly on a %s order raises and writes nothing",
    async (status) => {
      const { id, staff } = await newOrder();
      if (status === "canceled")
        await call("POST", `/v1/orders/${id}/cancel`, {
          body: { accepted_fee: "none" },
          cookie: staff.cookie,
        });
      else await q("update core.orders set status = $2 where id = $1", [id, status]);
      const before = await snapshot(id);
      expect(await codeOfEdit({ id: staff.id, role: "agent" }, id)).toBe("ED001");
      expect(await snapshot(id)).toBe(before);
    },
  );

  it.each(["proposed", "accepted", "arrived"])(
    "DR06 editOrder: core.edit_order called directly on an order with a %s pickup mission raises and writes nothing",
    async (status) => {
      const { id, staff } = await newOrder();
      await q(
        `insert into core.missions (order_id, kind, status, accepted_at, arrived_at) values ($1, 'pickup', $2, '2000-01-01T00:00:00Z', ${status === "arrived" ? "now()" : "null"})`,
        [id, status],
      );
      const before = await snapshot(id);
      expect(await codeOfEdit({ id: staff.id, role: "agent" }, id)).toBe("ED002");
      expect(await snapshot(id)).toBe(before);
    },
  );

  it("DR06 editOrder: core.edit_order refuses a customer, a driver, an unknown order and a role outside the four, writing nothing", async () => {
    const { id, client } = await newOrder();
    const before = await snapshot(id);
    for (const [who, role] of [
      [client, "individual"],
      [await person("driver"), "driver"],
      [await person("accountant"), "accountant"],
      [await person("customer_service"), "customer_service"],
    ] as const)
      expect(await codeOfEdit({ id: who.id, role }, id), role).toBe("42501");
    expect(await snapshot(id)).toBe(before);
    const staff = await person("agent");
    const [fields, parcels] = await directArgs(id);
    expect(
      await codeOf(
        asApp(
          testDb,
          { user: staff.id, role: "agent" },
          "select core.edit_order($1::uuid, now(), $2::jsonb, null, $3::jsonb, null, null, null)",
          [randomUUID(), fields, parcels],
        ),
      ),
    ).toBe("P0002");
  });

  it("DR06 editOrder: the app login has no UPDATE on the money, the service, the slots or the zones of an order (RV-21), even for staff", async () => {
    const { id, staff } = await newOrder();
    const before = await snapshot(id);
    for (const set of [
      "total_millimes = 1",
      "lines = '[]'::jsonb",
      "service = 'express'",
      "pickup_slot_start = now()",
      "delivery_slot_start = now()",
      "departure_zone_id = null",
      "arrival_zone_id = null",
      "sender_name = 'X'",
      "content = 'X'",
      "fragile = true",
      "status = 'delivered'",
    ])
      expect(
        await codeOf(
          asApp(
            testDb,
            { user: staff.id, role: "agent" },
            `update core.orders set ${set} where id = $1`,
            [id],
          ),
        ),
        set,
      ).toBe("42501");
    expect(await snapshot(id)).toBe(before);
  });
});

describe("BO-04 DR06 editOrder: races (R406, RV-01)", () => {
  it("DR06 editOrder: an edit and an assignment of the same order at once: one wins, the other gets its refusal, nothing is half written", async () => {
    const driver = await person("driver");
    await readyDriver(q, driver.id);
    for (const edit_first of [true, false]) {
      const { id, total, staff } = await newOrder();
      const ops = await person("operations");
      const before = await snapshot(id);
      const assign = () =>
        codeOf(
          asApp(
            testDb,
            { user: ops.id, role: "operations" },
            "select core.assign_mission($1::uuid, $2::uuid, 'confirmed', 'app', null, now())",
            [id, driver.id],
          ),
        );
      const patch = () =>
        edit(staff, id, { accepted_total_millimes: total, sender: { name: "Course" } });
      const [res, code] = edit_first
        ? await Promise.all([patch(), assign()]).then(([r, c]) => [r, c] as const)
        : await Promise.all([assign(), patch()]).then(([c, r]) => [r, c] as const);
      const missions = Number(
        (await q("select count(*) as n from core.missions where order_id = $1", [id])).rows[0].n,
      );
      const name = (await q("select sender_name from core.orders where id = $1", [id])).rows[0]
        .sender_name;
      const audits = Number(
        (
          await q(
            "select count(*) as n from gestion.audit_events where entity_id = $1 and action = 'order.edit'",
            [id],
          )
        ).rows[0].n,
      );
      // the assignment never fails: the edit changes no state, so it either runs first (then the mission opens) or is refused after it
      expect(code).toBe("ok");
      expect(missions).toBe(1);
      if (res.statusCode === 200) {
        expect([name, audits]).toEqual(["Course", 1]);
      } else {
        expect(res.statusCode).toBe(409);
        expect(res.json().error.fields).toEqual([{ name: "status", reason: "missionOpen" }]);
        expect(audits).toBe(0);
        expect(name).not.toBe("Course");
        // the order is as it was, apart from the mission rows the assignment wrote
        const after = JSON.parse(await snapshot(id));
        expect(after.order).toEqual(JSON.parse(before).order);
      }
    }
  });

  it.each(["sms.tracking", "sms.failed"])(
    "R406 R903 GH-335 editOrder: a phone edited while %s is being sent is not blocked, and ends the link just minted",
    async (topic) => {
      const quiet = new CaptureSms();
      for (let i = 0; i < 20 && (await runTrackingSms(workerDb, quiet, WEB)) > 0; i += 1);
      for (let i = 0; i < 20 && (await runRecipientSms(workerDb, quiet, WEB)) > 0; i += 1);
      const { id, staff } = await newOrder();
      if (topic === "sms.failed") {
        await q("delete from core.outbox where payload->>'order_id' = $1", [id]);
        await q("insert into core.outbox (topic, payload) values ($1, $2)", [
          topic,
          JSON.stringify({ order_id: id }),
        ]);
      }
      const next = { recipient: { phone: "+21620888333" } };
      const shown = (await edit(staff, id, { accepted_total_millimes: null, ...next })).json();
      let token = "";
      let during: number | "blocked" | undefined;
      let applying: ReturnType<typeof edit> | undefined;
      class Editing extends SmsSender {
        override async send(_phone: string, text: string): Promise<void> {
          token = /\/d\/([A-Za-z0-9_-]{22})/.exec(text)![1]!;
          applying = edit(staff, id, { accepted_total_millimes: shown.total_millimes, ...next });
          during = await Promise.race([
            applying.then((r) => r.statusCode),
            new Promise<"blocked">((resolve) => setTimeout(() => resolve("blocked"), 5_000)),
          ]);
        }
      }
      const run = topic === "sms.tracking" ? runTrackingSms : runRecipientSms;
      expect(await run(workerDb, new Editing(), WEB)).toBe(1);
      await applying;
      expect(during).toBe(200);
      expect((await call("GET", `/v1/recipient-links/${token}`)).statusCode).toBe(404);
    },
  );

  it("DR06 editOrder: the creation SMS in flight during an edit of the phone cannot leave a working link for the old phone (R406)", async () => {
    const { id, staff } = await newOrder();
    const next = { recipient: { phone: "+21620888777" } };
    const shown = (await edit(staff, id, { accepted_total_millimes: null, ...next })).json();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let readPhone!: (phone: string) => void;
    const read = new Promise<string>((resolve) => (readPhone = resolve));
    const hash = `race${randomUUID().replace(/-/g, "")}`;
    // the worker of the SMS: reads the payload (the old phone), then mints, in the same transaction as the real one
    const worker = workerDb.withWorker(async (tx) => {
      const p = (await tx.execute(sql`select core.sms_tracking_payload(${id}::uuid) as p`))
        .rows[0] as { p: { phone: string } };
      readPhone(p.p.phone);
      await held;
      await tx.execute(
        sql`select core.mint_recipient_link(${id}::uuid, ${hash}, now() + interval '30 days')`,
      );
    });
    expect(await read).toBe("+21620888001");
    const applying = edit(staff, id, { accepted_total_millimes: shown.total_millimes, ...next });
    await new Promise((resolve) => setTimeout(resolve, 400));
    release();
    await worker;
    expect((await applying).statusCode).toBe(200);
    // whichever came first, the link made for the old phone does not work any more
    const links = (
      await q(
        "select (expires_at > now()) as alive from core.recipient_links where order_id = $1 and token_hash = $2",
        [id, hash],
      )
    ).rows;
    expect(links.every((l) => l.alive === false)).toBe(true);
  });
});

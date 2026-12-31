import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { parse } from "yaml";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SmsSender } from "../auth/sms.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { bundledSpecPath } from "../http/spec.ts";
import { runSlotSms } from "../orders/slot-sms.ts";
import { runPurgeRecipientPositions } from "../orders/slot-sms.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { account, asApp } from "./cash-seed.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// GH-38 SUI-03 R503 R903 D2 T12 T50: the recipient acts on the personal link (PATCH /v1/recipient-links/{token}), over HTTP, against a real
// database and Redis. Fake names, Tunisian-format fake phones.

const ORIGIN = "https://gofast.example";
const WEB = "https://app.gofast.example";
const SECRET = "s".repeat(40);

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
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const one = async (text: string, values: unknown[] = []) => (await q(text, values)).rows[0];
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const token = () => randomBytes(16).toString("base64url");
let ip = "10.40.0.1";
let seq = 0;

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 4);
  workerDb = new Db(testDb.url("fastgo_worker"), 2);
  const deps = { db: appDb, redis, authSecret: SECRET, totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(auth, pricingOptions(deps), ordersOptions({ ...deps, webUrl: WEB }));
  app = await createApp(
    { trustProxy: false },
    { ...auth, controllers: merged.controllers, providers: merged.providers },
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

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const spec = parse(readFileSync(bundledSpecPath(), "utf8")) as Json;
const ajv = new Ajv2020({ strict: false, validateSchema: false });
const deref = (node: Json): Json =>
  typeof node.$ref === "string"
    ? deref(
        (node.$ref as string)
          .split("/")
          .slice(1)
          .reduce((n: Json, k: string) => n[k], spec),
      )
    : node;
/** The body against the contract's schema of that answer (the check can fail: it returns the validator's errors). */
const matchesContract = (method: "get" | "patch", status: number, body: unknown) => {
  const validate = ajv.compile({
    ...deref(spec.paths["/v1/recipient-links/{token}"][method].responses[String(status)]).content[
      "application/json"
    ].schema,
    components: spec.components,
  });
  return validate(body) ? true : JSON.stringify(validate.errors);
};

const get = (tok: string) =>
  app.inject({ method: "GET", url: `/v1/recipient-links/${tok}`, remoteAddress: ip });
const patch = (tok: string, body: unknown) =>
  app.inject({
    method: "PATCH",
    url: `/v1/recipient-links/${tok}`,
    remoteAddress: ip,
    payload: body as object,
  });

type Spec = {
  senderPhone?: string | null;
  senderLocale?: "fr" | "ar" | "en";
  orderLocale?: "fr" | "ar" | "en";
  /** one entry per parcel: failed attempts and the minutes since its latest failure (null: never failed, still in transit) */
  parcels?: { attempts: number; failedMinAgo: number | null }[];
  endedHoursAgo?: number;
  linkExpiresInH?: number;
  /** the delivery address is a saved one of the address book (not archived) */
  saved?: boolean;
};
let driverId: string | undefined;
let zoneId: string | undefined;
/** An order with its parcels (failed ones with a failure row) and one live link. */
async function seed(o: Spec = {}) {
  seq += 1;
  const owner = randomUUID();
  await q(
    `insert into core.accounts (id, kind, role, full_name, phone_e164, locale) values ($1, 'customer', 'individual', 'Client Lien', $2, $3)`,
    [owner, `+2162088${String(1000 + seq)}`, o.senderLocale ?? "en"],
  );
  zoneId ??= (
    await one(
      `insert into core.zones (name, name_ar, name_en, governorate) values ('Alpha', 'ألفا', 'Alpha', 'Tunis') returning id`,
    )
  ).id as string;
  const pickup = randomUUID();
  const dropAddr = randomUUID();
  const recipient = randomUUID();
  await q(
    `insert into core.addresses (id, owner_account_id, line, zone_id, archived_at) values ($1, $2, 'Rue Départ Test', $3, now())`,
    [pickup, owner, zoneId],
  );
  await q(
    `insert into core.addresses (id, owner_account_id, line, landmark, zone_id, archived_at) values ($1, $2, '34 Avenue Test', 'Près de la mosquée', $4, case when $3 then null else now() end)`,
    [dropAddr, owner, o.saved ?? false, zoneId],
  );
  await q(
    `insert into core.recipients (id, owner_account_id, name, phone_e164, address_id, archived_at) values ($1, $2, 'Destinataire Test', '+21620999001', $3, case when $4 then null else now() end)`,
    [recipient, owner, dropAddr, o.saved ?? false],
  );
  const order = randomUUID();
  const tracking = `FG-UP${String(seq).padStart(2, "0")}-${String(2000 + seq)}`;
  await q(
    `insert into core.orders (id, tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, recipient_locale, total_millimes, pickup_address_id, recipient_id, sender_name, sender_phone)
     values ($1, $2, $3, $3, 'standard', 'cashDelivery', 'sender', $4, 8000, $5, $6, 'Sami Expéditeur', $7)`,
    [
      order,
      tracking,
      owner,
      o.orderLocale ?? "fr",
      pickup,
      recipient,
      o.senderPhone === undefined ? "+21620555111" : o.senderPhone,
    ],
  );
  if (!driverId) driverId = await account(testDb, "driver");
  const mission = (
    await one(
      `insert into core.missions (order_id, driver_id, kind, status, offered_at, accepted_at, arrived_at)
       values ($1, $2, 'delivery', 'arrived', now() - interval '2 days', now() - interval '2 days', now() - interval '2 days') returning id`,
      [order, driverId],
    )
  ).id as string;
  const parcels: string[] = [];
  let pos = 0;
  for (const p of o.parcels ?? [{ attempts: 1, failedMinAgo: 60 }]) {
    pos += 1;
    const id = randomUUID();
    parcels.push(id);
    await q(
      `insert into core.parcels (id, order_id, position, size, weight_declared_g, proof_level, cod_millimes)
       values ($1, $2, $3, 'small', 800, 'codeOrPhotoWithPosition', 0)`,
      [id, order, pos],
    );
    if (p.failedMinAgo === null) {
      await q(`update core.parcels set status = 'in_transit' where id = $1`, [id]);
      continue;
    }
    await q(`update core.parcels set status = 'delivery_failed', attempts = $2 where id = $1`, [
      id,
      p.attempts,
    ]);
    const file = (
      await one(
        `insert into core.files (storage_key, mime_type, size_bytes, sha256, scanned_at) values ($1, 'image/jpeg', 2000, $2, now()) returning id`,
        [`photo/${randomUUID()}`, "a".repeat(64)],
      )
    ).id as string;
    const photo = (
      await one(
        `insert into core.mission_photos (mission_id, file_id, driver_id) values ($1, $2, $3) returning id`,
        [mission, file, driverId],
      )
    ).id as string;
    await q(
      `insert into core.mission_failures (order_id, mission_id, parcel_id, driver_id, client_event_id, reason_code, reason_note, photo_id, occurred_at, received_at)
       values ($1, $2, $3, $4, $5, 'recipientAbsent', 'Note interne du livreur', $6, now() - make_interval(mins => $7), now() - make_interval(mins => $7))`,
      [order, mission, id, driverId, randomUUID(), photo, p.failedMinAgo],
    );
  }
  if (o.endedHoursAgo !== undefined) {
    // the trigger stamps ended_at with the time of the status change: move it back in a second update
    await q(`update core.orders set status = 'delivered' where id = $1`, [order]);
    await q(`update core.orders set ended_at = now() - make_interval(hours => $2) where id = $1`, [
      order,
      o.endedHoursAgo,
    ]);
  }
  const tok = token();
  await q(
    `insert into core.recipient_links (order_id, token_hash, locale, expires_at) values ($1, $2, $3, now() + make_interval(hours => $4))`,
    [order, sha(tok), o.orderLocale ?? "fr", o.linkExpiresInH ?? 24],
  );
  return { tok, order, tracking, parcels, owner, dropAddr, recipient, mission };
}

/** How many sender-SMS rows the outbox holds (a sent row is emptied, so they are counted, not read). */
const slotRows = async () =>
  (await one(`select count(*)::int as n from core.outbox where topic = 'sms.slot'`)).n as number;
const slotSms = async () => {
  const sender = new CaptureSms();
  await runSlotSms(workerDb, sender);
  return sender.sent;
};
const queue = async (statuses = ["delivery_failed"]) => {
  const ops = await account(testDb, "operations");
  const rows = await asApp(
    testDb,
    { user: ops, role: "operations" },
    `select * from core.parcel_queue($1::text[], null, null, null, 200)`,
    [`{${statuses.join(",")}}`],
  );
  return rows;
};
const driverView = async (mission: string) => {
  const rows = await asApp(
    testDb,
    { user: driverId!, role: "driver" },
    `select * from core.driver_missions(null::text[], null, null, 1, now(), $1::uuid)`,
    [mission],
  );
  return rows[0];
};

describe("SUI-03 R503 T12: the answer carries the failure, the offer and the choice", () => {
  it("T12 SUI-03 GET: last_failure holds the reason and time only; slot_offer lists the R503 windows; chosen_slot and position_shared_at are null", async () => {
    ip = "10.40.1.1";
    const s = await seed({ parcels: [{ attempts: 1, failedMinAgo: 60 }] });
    const res = await get(s.tok);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(matchesContract("get", 200, body)).toBe(true);
    expect(body.last_failure.reason_code).toBe("recipientAbsent");
    expect(Object.keys(body.last_failure).sort()).toEqual(["at", "reason_code"]);
    expect(JSON.stringify(body)).not.toContain("Note interne");
    const failedAt = Date.parse(body.last_failure.at);
    expect(Math.abs(Date.now() - 60 * 60_000 - failedAt)).toBeLessThan(120_000);
    expect(Date.parse(body.slot_offer.answer_by)).toBe(failedAt + 24 * 3_600_000);
    expect(body.slot_offer.windows.length).toBeGreaterThan(3);
    for (const w of body.slot_offer.windows) {
      expect(Date.parse(w.start_at)).toBeGreaterThan(Date.now());
      expect(Date.parse(w.end_at)).toBeLessThanOrEqual(failedAt + 48 * 3_600_000);
    }
    expect(body.chosen_slot).toBeNull();
    expect(body.position_shared_at).toBeNull();
  });

  it("T12 SUI-03 GET: nothing failed, or a parcel with no try left (R501), or an answer delay gone: last_failure and slot_offer as the rules say", async () => {
    ip = "10.40.1.2";
    const none = (
      await get((await seed({ parcels: [{ attempts: 0, failedMinAgo: null }] })).tok)
    ).json();
    expect([none.last_failure, none.slot_offer, none.chosen_slot]).toEqual([null, null, null]);
    const noTry = (
      await get((await seed({ parcels: [{ attempts: 2, failedMinAgo: 60 }] })).tok)
    ).json();
    expect(noTry.last_failure).not.toBeNull();
    expect(noTry.parcels[0].no_try_left).toBe(true); // R501
    expect(noTry.slot_offer).toBeNull();
    const late = (
      await get((await seed({ parcels: [{ attempts: 1, failedMinAgo: 25 * 60 }] })).tok)
    ).json();
    expect(late.last_failure).not.toBeNull();
    expect(late.slot_offer).toBeNull();
  });

  it("T12 SUI-03 pick a window: 200 with chosen_slot, visible on the parcel queue, one sender SMS in the sender's language (Tunis time), replay sends nothing, re-pick replaces and sends one more", async () => {
    ip = "10.40.2.1";
    const s = await seed({ senderLocale: "en" });
    const base = await slotRows();
    const offer = (await get(s.tok)).json().slot_offer;
    const [w1, w2] = [offer.windows[0], offer.windows[1]];
    const res = await patch(s.tok, { slot: w1 });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const body = res.json();
    expect(matchesContract("patch", 200, body)).toBe(true);
    expect(body.chosen_slot).toMatchObject(w1);
    expect(Math.abs(Date.parse(body.chosen_slot.chosen_at) - Date.now())).toBeLessThan(60_000);
    // SUI-01 (0210): the arrival time of the page is the end of that window, in this answer and on the next read
    expect(Date.parse(body.eta_at)).toBe(Date.parse(w1.end_at));
    expect(Date.parse(body.eta_from)).toBe(Date.parse(w1.start_at));
    const read = (await get(s.tok)).json();
    expect(read.eta_at).toBe(body.eta_at);
    expect(read.chosen_slot).toEqual(body.chosen_slot);
    // dispatch sees it on the queue
    const item = (await queue()).find((r) => r.parcel_id === s.parcels[0]);
    expect(Date.parse(item!.recipient_slot_start)).toBe(Date.parse(w1.start_at));
    expect(Date.parse(item!.recipient_slot_end)).toBe(Date.parse(w1.end_at));
    // one outbox row: the template key and the order, no phone and no text
    expect(await slotRows()).toBe(base + 1);
    const row = await one(
      `select payload from core.outbox where topic = 'sms.slot' and payload->>'order_id' = $1`,
      [s.order],
    );
    expect(Object.keys(row.payload).sort()).toEqual(["end_at", "order_id", "start_at"]); // no phone, no text
    const sent = await slotSms();
    const mine = sent.filter((m) => m.text.includes(s.tracking));
    expect(mine).toHaveLength(1);
    expect(mine[0]!.phone).toBe("+21620555111");
    expect(mine[0]!.text).toMatch(/^Apex Delivery: the recipient of parcel /); // en: the sender account's language
    const hour = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Africa/Tunis",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(new Date(w1.start_at));
    expect(mine[0]!.text).toContain(hour);
    expect(mine[0]!.text).not.toContain("Destinataire Test");
    // replay: the same window, no new SMS, chosen_at unchanged
    const again = await patch(s.tok, { slot: w1 });
    expect(again.statusCode).toBe(200);
    expect(again.json().chosen_slot.chosen_at).toBe(body.chosen_slot.chosen_at);
    expect(await slotRows()).toBe(base + 1);
    // re-pick while the offer is open: replaced, one more SMS
    const re = await patch(s.tok, { slot: w2 });
    expect(re.statusCode).toBe(200);
    expect(re.json().chosen_slot).toMatchObject(w2);
    expect(await slotRows()).toBe(base + 2);
    const sent2 = await slotSms();
    expect(sent2.filter((m) => m.text.includes(s.tracking))).toHaveLength(1);
    const item2 = (await queue()).find((r) => r.parcel_id === s.parcels[0]);
    expect(Date.parse(item2!.recipient_slot_start)).toBe(Date.parse(w2.start_at));
  });

  it("T12 SUI-03 an order with no sender phone: the choice is stored and there is no SMS row at all", async () => {
    ip = "10.40.2.2";
    const s = await seed({ senderPhone: null });
    const base = await slotRows();
    const w = (await get(s.tok)).json().slot_offer.windows[0];
    expect((await patch(s.tok, { slot: w })).statusCode).toBe(200);
    expect((await get(s.tok)).json().chosen_slot).toMatchObject(w);
    expect(await slotRows()).toBe(base);
  });

  it("T12 SUI-03 R503 two failed parcels: the choice covers both; a parcel with no try left is not covered; a later parcel move clears the choice", async () => {
    ip = "10.40.2.3";
    const s = await seed({
      parcels: [
        { attempts: 1, failedMinAgo: 90 },
        { attempts: 1, failedMinAgo: 30 },
        { attempts: 2, failedMinAgo: 30 },
      ],
    });
    const offer = (await get(s.tok)).json().slot_offer;
    // the clock is the LATEST covered failure (30 min ago) + 24 h
    expect(
      Math.abs(Date.parse(offer.answer_by) - (Date.now() - 30 * 60_000 + 24 * 3_600_000)),
    ).toBeLessThan(120_000);
    // the windows end before the EARLIEST covered failure (90 min ago) + 48 h
    for (const w of offer.windows)
      expect(Date.parse(w.end_at)).toBeLessThanOrEqual(
        Date.now() - 90 * 60_000 + 48 * 3_600_000 + 120_000,
      );
    expect((await patch(s.tok, { slot: offer.windows[0] })).statusCode).toBe(200);
    const items = await queue();
    expect(items.find((r) => r.parcel_id === s.parcels[0])!.recipient_slot_start).not.toBeNull();
    expect(items.find((r) => r.parcel_id === s.parcels[1])!.recipient_slot_start).not.toBeNull();
    expect(items.find((r) => r.parcel_id === s.parcels[2])!.recipient_slot_start).toBeNull();
    // dispatch moves the two parcels on (a new try): the choice is gone from the queue and from the link
    await q(`update core.parcels set status = 'at_depot' where id = any($1::uuid[])`, [
      [s.parcels[0], s.parcels[1]],
    ]);
    const after = (await queue(["at_depot"])).filter((r) =>
      [s.parcels[0], s.parcels[1]].includes(r.parcel_id),
    );
    expect(after.map((r) => r.recipient_slot_start)).toEqual([null, null]);
    expect((await get(s.tok)).json().chosen_slot).toBeNull();
  });

  it("R501 SUI-03 a parcel with no try left stays the news at the depot, has no code, and hides nothing of the one that comes", async () => {
    ip = "10.40.2.7";
    const s = await seed({
      parcels: [
        { attempts: 2, failedMinAgo: 30 },
        { attempts: 1, failedMinAgo: 30 },
      ],
    });
    const w = (await get(s.tok)).json().slot_offer.windows[0];
    expect((await patch(s.tok, { slot: w })).statusCode).toBe(200);
    await q("update core.parcels set status = 'at_depot' where id = any($1::uuid[])", [s.parcels]);
    const both = (await get(s.tok)).json();
    expect(both.parcels.map((p: { no_try_left: boolean }) => p.no_try_left)).toEqual([true, false]);
    expect(both.parcels[0].delivery_code).toBeNull();
    // the window of the second parcel is the arrival time: the first one, with none, does not come
    expect(Date.parse(both.eta_from)).toBe(Date.parse(w.start_at));
    expect(Date.parse(both.eta_at)).toBe(Date.parse(w.end_at));
    expect(both.last_failure.reason_code).toBe("recipientAbsent");
    // only the first one is left: the failure is still there, with no time and no window
    await q("update core.parcels set status = 'returning' where id = $1", [s.parcels[1]]);
    const alone = (await get(s.tok)).json();
    expect(alone.last_failure).not.toBeNull();
    expect([alone.eta_from, alone.eta_at, alone.slot_offer]).toEqual([null, null, null]);
    // the second one handed over in its window: that past window is not the arrival of the first
    await q("update core.parcels set status = 'at_depot', attempts = 1 where id = $1", [
      s.parcels[1],
    ]);
    await q("update core.parcels set status = 'in_transit' where id = $1", [s.parcels[1]]);
    await q("update core.parcels set status = 'handed_over' where id = $1", [s.parcels[1]]);
    const handed = (await get(s.tok)).json();
    expect([handed.eta_from, handed.eta_at]).toEqual([null, null]);
  });

  it("T12 SUI-03 a window that fails again later is not carried over: a new failure makes a new offer with no choice", async () => {
    ip = "10.40.2.4";
    const s = await seed();
    const w = (await get(s.tok)).json().slot_offer.windows[0];
    await patch(s.tok, { slot: w });
    await q(`update core.parcels set status = 'in_transit' where id = $1`, [s.parcels[0]]);
    await q(`update core.parcels set status = 'delivery_failed' where id = $1`, [s.parcels[0]]);
    const photo = (
      await one(`select id from core.mission_photos where mission_id = $1`, [s.mission])
    ).id as string;
    expect(photo).toBeTruthy();
    const file = (
      await one(
        `insert into core.files (storage_key, mime_type, size_bytes, sha256, scanned_at) values ($1, 'image/jpeg', 2000, $2, now()) returning id`,
        [`photo/${randomUUID()}`, "b".repeat(64)],
      )
    ).id as string;
    const ph2 = (
      await one(
        `insert into core.mission_photos (mission_id, file_id, driver_id) values ($1, $2, $3) returning id`,
        [s.mission, file, driverId],
      )
    ).id as string;
    await q(
      `insert into core.mission_failures (order_id, mission_id, parcel_id, driver_id, client_event_id, reason_code, photo_id, occurred_at, received_at)
       values ($1, $2, $3, $4, $5, 'phoneUnreachable', $6, now(), now())`,
      [s.order, s.mission, s.parcels[0], driverId, randomUUID(), ph2],
    );
    const body = (await get(s.tok)).json();
    expect(body.chosen_slot).toBeNull();
    expect(body.eta_at).toBeNull(); // SUI-01 (0210): the old window is not the arrival time any more
    expect(body.last_failure.reason_code).toBe("phoneUnreachable");
  });
});

describe("SUI-03 R503 R903: the refusals write nothing", () => {
  it("T12 SUI-03 slotNotOffered (no offer) and slotInvalid (not one of the windows) are 422 on `slot`, and a language in the same body is not applied either", async () => {
    ip = "10.40.3.1";
    const s = await seed();
    const base = await slotRows();
    const offer = (await get(s.tok)).json().slot_offer;
    const bad = { start_at: "2030-01-01T08:00:00.000Z", end_at: "2030-01-01T10:00:00.000Z" };
    const invalid = await patch(s.tok, { locale: "en", slot: bad });
    expect(invalid.statusCode).toBe(422);
    expect(invalid.json().error.code).toBe("RULE_REFUSED");
    expect(invalid.json().error.fields).toEqual([{ name: "slot", reason: "slotInvalid" }]);
    const half = await patch(s.tok, {
      slot: { start_at: offer.windows[0].start_at, end_at: offer.windows[1].end_at },
    });
    expect(half.json().error.fields).toEqual([{ name: "slot", reason: "slotInvalid" }]);
    expect((await get(s.tok)).json().locale).toBe("fr");
    expect(
      (await one(`select recipient_locale from core.orders where id = $1`, [s.order]))
        .recipient_locale,
    ).toBe("fr");
    expect(await slotRows()).toBe(base);
    const none = await seed({ parcels: [{ attempts: 0, failedMinAgo: null }] });
    const no = await patch(none.tok, { slot: bad });
    expect(no.statusCode).toBe(422);
    expect(no.json().error.fields).toEqual([{ name: "slot", reason: "slotNotOffered" }]);
    expect(
      (
        await one(
          `select count(*)::int as n from core.recipient_slot_choices where parcel_id = any($1::uuid[])`,
          [none.parcels],
        )
      ).n,
    ).toBe(0);
    expect(
      (
        await one(
          `select count(*)::int as n from core.recipient_slot_choices where parcel_id = any($1::uuid[])`,
          [s.parcels],
        )
      ).n,
    ).toBe(0);
  });

  it("T12 SUI-03 the answer delay gone: slotNotOffered; a window equal to the stored choice is still a 200 with nothing written", async () => {
    ip = "10.40.3.2";
    const s = await seed();
    const base = await slotRows();
    const w = (await get(s.tok)).json().slot_offer.windows[0];
    expect((await patch(s.tok, { slot: w })).statusCode).toBe(200);
    // the offer closes (the failure is now 25 h old)
    await q(
      `update core.mission_failures set occurred_at = now() - interval '25 hours' where order_id = $1`,
      [s.order],
    );
    const body = (await get(s.tok)).json();
    expect(body.slot_offer).toBeNull();
    expect(body.chosen_slot).toMatchObject(w);
    expect((await patch(s.tok, { slot: w })).statusCode).toBe(200);
    expect(await slotRows()).toBe(base + 1);
    const other = { start_at: "2030-01-01T08:00:00.000Z", end_at: "2030-01-01T10:00:00.000Z" };
    expect((await patch(s.tok, { slot: other })).json().error.fields).toEqual([
      { name: "slot", reason: "slotNotOffered" },
    ]);
  });

  it("T12 SUI-03 an ended order: landmark, position and slot are 409 orderEnded on that field (also for a replay), the language still changes", async () => {
    ip = "10.40.3.3";
    const s = await seed({ endedHoursAgo: 1 });
    const w = { start_at: "2030-01-01T08:00:00.000Z", end_at: "2030-01-01T10:00:00.000Z" };
    for (const [name, body] of [
      ["landmark", { landmark: "Près du café" }],
      ["position", { position: { lat: 36.8, lng: 10.18, accuracy_m: 20 } }],
      ["slot", { slot: w }],
    ] as const) {
      const res = await patch(s.tok, body);
      expect(res.statusCode, name).toBe(409);
      expect(res.json().error.code).toBe("STATE_CONFLICT");
      expect(res.json().error.fields).toEqual([{ name, reason: "orderEnded" }]);
    }
    // the same landmark as stored (a replay) is still refused once the order has ended
    expect((await patch(s.tok, { landmark: "Près de la mosquée" })).statusCode).toBe(409);
    const ok = await patch(s.tok, { locale: "en" });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().locale).toBe("en");
  });

  it("SUI-03 the body: empty, unknown property, out of range, a language not offered are 400 with nothing written; a bad token shape is 400 and counts as a miss", async () => {
    ip = "10.40.3.4";
    const s = await seed();
    for (const body of [
      {},
      { nope: 1 },
      { locale: "de" },
      { landmark: "x".repeat(301) },
      { position: { lat: 91, lng: 10, accuracy_m: 5 } },
      { position: { lat: 36, lng: 10 } },
      { position: { lat: 36, lng: 10, accuracy_m: 100001 } },
      { slot: { start_at: "demain" } },
    ])
      expect((await patch(s.tok, body)).statusCode, JSON.stringify(body)).toBe(400);
    const badTok = await patch("nope", { locale: "en" });
    expect(badTok.statusCode).toBe(400);
    expect(badTok.body).not.toContain("nope");
  });

  it("T11 SUI-03 an unknown token is 404 with no-store, and the misses are counted as GET does: too many is 429 with Retry-After, also with a live link", async () => {
    ip = "10.40.3.5";
    const live = await seed();
    const miss = await patch(token(), { locale: "en" });
    expect(miss.statusCode).toBe(404);
    expect(miss.headers["cache-control"]).toBe("no-store");
    let last = miss;
    for (let i = 0; i < 20; i += 1) last = await patch(token(), { locale: "en" });
    expect(last.statusCode).toBe(429);
    expect(Number(last.headers["retry-after"])).toBeGreaterThan(0);
    expect((await patch(live.tok, { locale: "en" })).statusCode).toBe(429);
    expect((await get(live.tok)).statusCode).toBe(429);
    ip = "10.40.3.6";
    expect((await patch(live.tok, { locale: "en" })).statusCode).toBe(200);
    // an expired link is the same 404
    const old = await seed({ linkExpiresInH: -1 });
    expect((await patch(old.tok, { locale: "en" })).statusCode).toBe(404);
  });
});

describe("T50 R903 R904: the language of the link", () => {
  it("T50 SUI-03 the sender chose en, the recipient switches to ar: the link answers ar with the same number, codes and amount, and the next SMS to the recipient is ar", async () => {
    ip = "10.40.4.1";
    const s = await seed({ orderLocale: "en", senderLocale: "en" });
    await q(
      `insert into core.delivery_codes (parcel_id, code_hash, code_sealed, expires_at) values ($1, 'h', 'x', now() + interval '1 day')`,
      [s.parcels[0]],
    );
    const before = (await get(s.tok)).json();
    expect(before.locale).toBe("en");
    const res = await patch(s.tok, { locale: "ar" });
    expect(res.statusCode).toBe(200);
    const after = res.json();
    expect(matchesContract("patch", 200, after)).toBe(true);
    expect(after.locale).toBe("ar");
    expect((await get(s.tok)).json().locale).toBe("ar");
    for (const k of [
      "tracking_number",
      "amount_due_millimes",
      "address",
      "sender_name",
      "parcels",
    ] as const)
      expect(after[k]).toEqual(before[k]);
    expect(after.tracking_number).toBe(s.tracking);
    expect(
      (await one(`select recipient_locale from core.orders where id = $1`, [s.order]))
        .recipient_locale,
    ).toBe("ar");
    const [payload] = await asApp(
      testDb,
      null,
      `select core.sms_tracking_payload($1::uuid) as p`,
      [s.order],
      "fastgo_worker",
    );
    expect(payload!.p.locale).toBe("ar");
    // the same language again is a replay: 200
    expect((await patch(s.tok, { locale: "ar" })).statusCode).toBe(200);
  });
});

describe("SUI-03 D2: the landmark and the position", () => {
  it('SUI-03 landmark replaces the landmark of this order\'s delivery address only; "" clears it; a saved address of the address book is copied, not edited', async () => {
    ip = "10.40.5.1";
    const s = await seed();
    expect((await get(s.tok)).json().landmark).toBe("Près de la mosquée");
    const res = await patch(s.tok, { landmark: "En face de la pharmacie" });
    expect(res.statusCode).toBe(200);
    expect(res.json().landmark).toBe("En face de la pharmacie");
    expect(
      (await one(`select landmark from core.addresses where id = $1`, [s.dropAddr])).landmark,
    ).toBe("En face de la pharmacie");
    expect((await patch(s.tok, { landmark: "" })).json().landmark).toBeNull();
    // the address book's own row
    const b = await seed({ saved: true });
    const res2 = await patch(b.tok, { landmark: "Chez le boulanger" });
    expect(res2.statusCode).toBe(200);
    expect(res2.json().landmark).toBe("Chez le boulanger");
    expect(
      (await one(`select landmark, archived_at from core.addresses where id = $1`, [b.dropAddr]))
        .landmark,
    ).toBe("Près de la mosquée");
    expect(
      (await one(`select archived_at from core.recipients where id = $1`, [b.recipient]))
        .archived_at,
    ).toBeNull();
    const now = await one(
      `select r.id as rid, a.id as aid, a.archived_at, r.archived_at as rarch from core.orders o join core.recipients r on r.id = o.recipient_id join core.addresses a on a.id = r.address_id where o.id = $1`,
      [b.order],
    );
    expect(now.rid).not.toBe(b.recipient);
    expect(now.aid).not.toBe(b.dropAddr);
    expect(now.archived_at).not.toBeNull();
    expect(now.rarch).not.toBeNull();
  });

  it("SUI-03 position: stored for the link, answered as position_shared_at only (no coordinates), replaced by a new one, a replay keeps shared_at, and no staff-facing column has it", async () => {
    ip = "10.40.5.2";
    const s = await seed();
    const pos = { lat: 36.8065, lng: 10.1815, accuracy_m: 18.5 };
    const res = await patch(s.tok, { position: pos });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.position_shared_at).not.toBeNull();
    expect(JSON.stringify(body)).not.toContain("36.8065");
    const first = await one(
      `select shared_at, lat, lng, accuracy_m from core.recipient_positions where order_id = $1`,
      [s.order],
    );
    expect([first.lat, first.lng, first.accuracy_m]).toEqual([36.8065, 10.1815, 18.5]);
    const again = await patch(s.tok, { position: pos });
    expect(again.json().position_shared_at).toBe(body.position_shared_at);
    const moved = await patch(s.tok, { position: { ...pos, lat: 36.8123 } });
    expect(Date.parse(moved.json().position_shared_at)).toBeGreaterThanOrEqual(
      Date.parse(body.position_shared_at),
    );
    expect(
      (await one(`select lat from core.recipient_positions where order_id = $1`, [s.order])).lat,
    ).toBe(36.8123);
    // the staff queue and the order detail columns carry no position. Four decimals: "36.81" also matches a time such as 18:38:36.813Z.
    expect(JSON.stringify(await queue())).not.toContain("36.8123");
  });

  it("SUI-03 the driver of the delivery leg gets recipient_position from accepted on, never while proposed, on the pickup leg, finished, or after the order ended", async () => {
    ip = "10.40.5.3";
    const s = await seed();
    await patch(s.tok, {
      landmark: "Près de l'école",
      position: { lat: 36.8, lng: 10.2, accuracy_m: 12 },
    });
    const set = (status: string) =>
      q(
        `update core.missions set status = $2, finished_at = case when $2 = 'finished' then now() end where id = $1`,
        [s.mission, status],
      );
    await set("proposed");
    expect((await driverView(s.mission))!.delivery_position_lat).toBeNull();
    expect((await driverView(s.mission))!.delivery_note).toBeNull();
    await set("accepted");
    const v = (await driverView(s.mission))!;
    expect([
      v.delivery_position_lat,
      v.delivery_position_lng,
      v.delivery_position_accuracy_m,
    ]).toEqual([36.8, 10.2, 12]);
    expect(Date.parse(v.delivery_position_shared_at)).toBeLessThanOrEqual(Date.now());
    expect(v.delivery_note).toBe("Près de l'école");
    await set("arrived");
    expect((await driverView(s.mission))!.delivery_position_lat).toBe(36.8);
    await set("finished");
    expect((await driverView(s.mission))!.delivery_position_lat).toBeNull();
    await set("arrived");
    await q(`update core.missions set kind = 'pickup' where id = $1`, [s.mission]);
    expect((await driverView(s.mission))!.delivery_position_lat).toBeNull();
    await q(`update core.missions set kind = 'delivery' where id = $1`, [s.mission]);
    await q(`update core.orders set status = 'delivered', ended_at = now() where id = $1`, [
      s.order,
    ]);
    expect((await driverView(s.mission))!.delivery_position_lat).toBeNull();
  });

  it("SUI-03 R406 the position is erased when the link stops working: an expired link, and an order ended more than 24 h ago; a live one stays", async () => {
    ip = "10.40.5.4";
    const live = await seed();
    const expired = await seed();
    const ended = await seed();
    for (const s of [live, expired, ended])
      await patch(s.tok, { position: { lat: 36.8, lng: 10.2, accuracy_m: 12 } });
    await q(
      `update core.recipient_links set expires_at = now() - interval '1 minute' where order_id = $1`,
      [expired.order],
    );
    await q(`update core.orders set status = 'delivered' where id = $1`, [ended.order]);
    await q(`update core.orders set ended_at = now() - interval '25 hours' where id = $1`, [
      ended.order,
    ]);
    expect(await runPurgeRecipientPositions(workerDb)).toBeGreaterThanOrEqual(2);
    const left = (
      await q(`select order_id from core.recipient_positions where order_id = any($1::uuid[])`, [
        [live.order, expired.order, ended.order],
      ])
    ).rows.map((r) => r.order_id);
    expect(left).toEqual([live.order]);
  });

  it("SUI-03 neither the token nor the position is written to the application log", async () => {
    ip = "10.40.5.5";
    const lines: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    const origErr = process.stderr.write.bind(process.stderr);
    process.stdout.write = ((c: string | Uint8Array) => (
      lines.push(String(c)),
      true
    )) as typeof process.stdout.write;
    process.stderr.write = ((c: string | Uint8Array) => (
      lines.push(String(c)),
      true
    )) as typeof process.stderr.write;
    const s = await seed();
    try {
      await patch(s.tok, { position: { lat: 36.123456, lng: 10.654321, accuracy_m: 9 } });
      await patch(token(), { locale: "en" });
    } finally {
      process.stdout.write = orig;
      process.stderr.write = origErr;
    }
    const all = lines.join("");
    expect(all).not.toContain(s.tok);
    expect(all).not.toContain("36.123456");
    expect(all).not.toContain("10.654321");
  });
});

describe("SUI-03 rights of the new definers", () => {
  it("only the app (and the worker for the SMS and the purge) may run the new functions; PUBLIC may not; the app has no right on the new tables", async () => {
    const fns = (
      await q(
        `select p.proname, pg_get_userbyid(p.proowner) as owner, p.prosecdef,
                has_function_privilege('public', p.oid, 'EXECUTE') as pub,
                has_function_privilege('fastgo_app', p.oid, 'EXECUTE') as app,
                has_function_privilege('fastgo_worker', p.oid, 'EXECUTE') as worker
           from pg_proc p where p.pronamespace = 'core'::regnamespace
            and p.proname in ('recipient_link_extra', 'recipient_link_lock', 'recipient_link_apply', 'sms_slot_payload', 'purge_recipient_positions')
          order by 1`,
      )
    ).rows;
    expect(fns.map((f) => [f.proname, f.prosecdef, f.pub, f.app, f.worker])).toEqual([
      ["purge_recipient_positions", true, false, false, true],
      ["recipient_link_apply", true, false, true, false],
      ["recipient_link_extra", true, false, true, false],
      ["recipient_link_lock", true, false, true, false],
      ["sms_slot_payload", true, false, false, true],
    ]);
    for (const t of ["recipient_positions", "recipient_slot_choices"]) {
      const r = await one(
        `select has_table_privilege('fastgo_app', 'core.' || $1, 'SELECT') as s, has_table_privilege('fastgo_app', 'core.' || $1, 'INSERT') as i,
                has_table_privilege('public', 'core.' || $1, 'SELECT') as p, (select relrowsecurity and relforcerowsecurity from pg_class where oid = ('core.' || $1)::regclass) as rls`,
        [t],
      );
      expect(r).toEqual({ s: false, i: false, p: false, rls: true });
    }
  });
});

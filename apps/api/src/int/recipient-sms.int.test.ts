import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SmsSender } from "../auth/sms.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { runRecipientReturns } from "../dispatch/recipient-returns.ts";
import { prepareRecipientSms, recipientSmsText, runRecipientSms } from "../orders/recipient-sms.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { account } from "./cash-seed.ts";
import { startDelivery } from "./driver-delivery-setup.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// GH-38 SUI-04 R503 T12 T50 R904: the recipient's three SMS (departure, failure, delivery) and the R503 return after 24 h without an answer.
// Real database, real triggers; fake names and Tunisian-format fake phones.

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

let driverId: string | undefined;
let zoneId: string | undefined;
type Spec = {
  locale?: "fr" | "ar" | "en";
  closed?: boolean;
  /** one entry per parcel: its state, its attempts and the hours since its latest failure (null: no failure row) */
  parcels?: { status: string; attempts?: number; failedHoursAgo?: number | null }[];
  orderStatus?: string;
};
/** An order on the road, with its delivery mission, its parcels (failed ones with a failure row) and a recipient. */
async function seed(o: Spec = {}) {
  seq += 1;
  const owner = await account(testDb, "individual", o.closed ? "closed" : "active");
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
    `insert into core.addresses (id, owner_account_id, line, zone_id, archived_at) values ($1, $2, '34 Avenue Test', $3, now())`,
    [dropAddr, owner, zoneId],
  );
  const phone = `+2162099${String(1000 + seq)}`;
  await q(
    `insert into core.recipients (id, owner_account_id, name, phone_e164, address_id, archived_at) values ($1, $2, 'Destinataire Test', $3, $4, now())`,
    [recipient, owner, phone, dropAddr],
  );
  const order = randomUUID();
  const tracking = `FG-S4${String(seq).padStart(2, "0")}-${String(3000 + seq)}`;
  await q(
    `insert into core.orders (id, tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, recipient_locale, total_millimes, pickup_address_id, recipient_id, sender_name, sender_phone)
     values ($1, $2, $3, $3, 'standard', 'cashDelivery', 'sender', $4, 8000, $5, $6, 'Sami Expéditeur', '+21620555111')`,
    [order, tracking, owner, o.locale ?? "fr", pickup, recipient],
  );
  if (o.orderStatus)
    await q(`update core.orders set status = $2 where id = $1`, [order, o.orderStatus]);
  driverId ??= await account(testDb, "driver");
  const mission = (
    await one(
      `insert into core.missions (order_id, driver_id, kind, status, offered_at)
       values ($1, $2, 'delivery', 'proposed', now() - interval '3 days') returning id`,
      [order, driverId],
    )
  ).id as string;
  const parcels: string[] = [];
  let pos = 0;
  for (const p of o.parcels ?? [{ status: "in_transit" }]) {
    pos += 1;
    const id = randomUUID();
    parcels.push(id);
    await q(
      `insert into core.parcels (id, order_id, position, size, weight_declared_g, proof_level, cod_millimes)
       values ($1, $2, $3, 'small', 800, 'codeOrPhotoWithPosition', 0)`,
      [id, order, pos],
    );
    await q(`update core.parcels set status = $2, attempts = $3 where id = $1`, [
      id,
      p.status,
      p.attempts ?? 0,
    ]);
    if (p.failedHoursAgo === undefined || p.failedHoursAgo === null) continue;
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
      `insert into core.mission_failures (order_id, mission_id, parcel_id, driver_id, client_event_id, reason_code, photo_id, occurred_at, received_at)
       values ($1, $2, $3, $4, $5, 'recipientAbsent', $6, now() - make_interval(hours => $7), now() - make_interval(hours => $7))`,
      [order, mission, id, driverId, randomUUID(), photo, p.failedHoursAgo],
    );
  }
  return { order, tracking, phone, parcels, mission, owner };
}

type S = Awaited<ReturnType<typeof seed>>;
let tick = 0;
/** A status event as the definers write it (the superuser stands for them: the trigger under test is the database's). */
async function event(
  s: S,
  e: {
    type: "order" | "parcel" | "mission";
    subject: string;
    from: string | null;
    to: string;
    failed?: { clientEventId: string; code?: string };
  },
) {
  tick += 1;
  return q(
    `insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, client_event_id, client_event_type, reason_code, reason_note)
     values ($1, $2, $3, $4, $5, $6, now() + make_interval(secs => $7), $8, $9, $10, $11)
     on conflict (actor_id, client_event_id) where client_event_id is not null do nothing`,
    [
      s.order,
      e.type,
      e.subject,
      e.from,
      e.to,
      driverId,
      tick,
      e.failed?.clientEventId ?? null,
      e.failed ? "deliveryFailed" : null,
      e.failed ? (e.failed.code ?? "recipientAbsent") : null,
      ["returned", "lost", "canceled"].includes(e.to) ? "test reason" : null,
    ],
  );
}
const accepted = (s: S) =>
  event(s, { type: "mission", subject: s.mission, from: "proposed", to: "accepted" });
const failedEvent = (s: S, parcel: string, clientEventId: string) =>
  event(s, {
    type: "parcel",
    subject: parcel,
    from: "in_transit",
    to: "delivery_failed",
    failed: { clientEventId },
  });
const orderTo = (s: S, from: string, to: string) =>
  event(s, { type: "order", subject: s.order, from, to });

const rows = async (s: S, topic: string) =>
  (
    await q(
      `select count(*)::int as n from core.outbox where topic = $1 and payload->>'order_id' = $2 and processed_at is null`,
      [topic, s.order],
    )
  ).rows[0].n as number;
const allRows = async (s: S) =>
  (
    await q(
      `select topic, payload from core.outbox where payload->>'order_id' = $1 order by created_at, id`,
      [s.order],
    )
  ).rows as { topic: string; payload: Record<string, unknown> }[];
/** Runs the pass and keeps only this order's messages (the other tests' rows are closed by their own pass). */
const send = async (s: S) => {
  const sender = new CaptureSms();
  await runRecipientSms(workerDb, sender, WEB);
  return sender.sent.filter((m) => m.text.includes(s.tracking));
};

/** The notice of this order's waiting row, as WhatsApp gets it: these two moments never leave by SMS (Helmi, 28 Dec 2026). */
const notice = async (s: S, topic: "sms.departure" | "sms.delivered") => {
  const row = await one(
    `select id, topic, payload from core.outbox where topic = $1 and payload->>'order_id' = $2 and processed_at is null`,
    [topic, s.order],
  );
  return prepareRecipientSms(workerDb, row as never, WEB, () => new Date());
};

describe("SUI-04 recipient SMS: one row per useful moment, written with the change", () => {
  it("SUI-04 departure: the delivery mission accepted writes one row, a retry leg writes a new one, a pickup mission writes none", async () => {
    const s = await seed();
    await accepted(s);
    expect(await rows(s, "sms.departure")).toBe(1);
    // a second leg after a retry: a new delivery mission accepted is a new departure
    await q(`update core.missions set status = 'finished', finished_at = now() where id = $1`, [
      s.mission,
    ]);
    const leg2 = (
      await one(
        `insert into core.missions (order_id, driver_id, kind, status, offered_at) values ($1, $2, 'delivery', 'proposed', now()) returning id`,
        [s.order, driverId],
      )
    ).id as string;
    await event(s, { type: "mission", subject: leg2, from: "proposed", to: "accepted" });
    expect(await rows(s, "sms.departure")).toBe(2);
    const pickup = (
      await one(
        `insert into core.missions (order_id, driver_id, kind, status, offered_at) values ($1, $2, 'pickup', 'proposed', now()) returning id`,
        [s.order, driverId],
      )
    ).id as string;
    await event(s, { type: "mission", subject: pickup, from: "proposed", to: "accepted" });
    expect(await rows(s, "sms.departure")).toBe(2);
  });

  it("SUI-04 departure: the text has the number in the order's language, no link, no amount, no code (fr, ar, en)", async () => {
    for (const locale of ["fr", "ar", "en"] as const) {
      const s = await seed({ locale });
      await accepted(s);
      const got = (await notice(s, "sms.departure"))!;
      expect(got.phone).toBe(s.phone);
      expect(got.text).not.toContain("http");
      expect(got.text).not.toMatch(/millimes|TND|DT|code/i);
      expect(got.text.startsWith("Apex Delivery")).toBe(true);
      expect(got.text).toMatch(
        { fr: /en route/, ar: /السائق/, en: /on the way/ }[locale] as RegExp,
      );
    }
  });

  it("SUI-04 failure: one row per failed-delivery event however many parcels failed in it; a replay of the event adds none", async () => {
    const s = await seed({
      parcels: [
        { status: "delivery_failed", attempts: 1, failedHoursAgo: 1 },
        { status: "delivery_failed", attempts: 1, failedHoursAgo: 1 },
      ],
    });
    const eventId = randomUUID();
    await failedEvent(s, s.parcels[0]!, eventId);
    // the second parcel of the same mission event carries no event id (as mission_delivery_failed writes it)
    tick += 1;
    await q(
      `insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, reason_code)
       values ($1, 'parcel', $2, 'in_transit', 'delivery_failed', $3, now() + make_interval(secs => $4), 'recipientAbsent')`,
      [s.order, s.parcels[1], driverId, tick],
    );
    expect(await rows(s, "sms.failed")).toBe(1);
    await failedEvent(s, s.parcels[0]!, eventId); // replay: same actor, same event id
    expect(await rows(s, "sms.failed")).toBe(1);
    // a second failed delivery (a new event) is a new SMS
    await failedEvent(s, s.parcels[0]!, randomUUID());
    expect(await rows(s, "sms.failed")).toBe(2);
  });

  it("SUI-04 failure: the SMS carries a fresh personal link that opens (GET 200), nothing else about the parcel", async () => {
    const s = await seed({
      locale: "en",
      parcels: [{ status: "delivery_failed", attempts: 1, failedHoursAgo: 1 }],
    });
    await failedEvent(s, s.parcels[0]!, randomUUID());
    const sent = await send(s);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toMatch(/did not succeed/);
    const m = /https:\/\/app\.gofast\.example\/en\/d\/([A-Za-z0-9_-]{22})/.exec(sent[0]!.text);
    expect(m).not.toBeNull();
    const res = await app.inject({ method: "GET", url: `/v1/recipient-links/${m![1]}` });
    expect(res.statusCode).toBe(200);
    expect(res.json().tracking_number).toBe(s.tracking);
    // The link's random token may spell anything ("...XtnDg" holds TND): the words are looked for in the rest of the text.
    expect(sent[0]!.text.replace(m![0], "")).not.toMatch(/millimes|TND|\bDT\b|code:/i);
  });

  it("SUI-04 R501 failure: when no failed parcel has a try left the SMS does not invite to pick a window, it says the parcel goes back (fr, ar, en)", async () => {
    for (const locale of ["fr", "ar", "en"] as const) {
      const s = await seed({
        locale,
        parcels: [
          { status: "delivery_failed", attempts: 2, failedHoursAgo: 1 },
          { status: "delivery_failed", attempts: 2, failedHoursAgo: 1 },
        ],
      });
      await failedEvent(s, s.parcels[0]!, randomUUID());
      const sent = await send(s);
      expect(sent, locale).toHaveLength(1);
      expect(sent[0]!.text, locale).toBe(
        recipientSmsText(
          "sms.failed",
          locale,
          s.tracking,
          /(https:\/\/\S+)/.exec(sent[0]!.text)![1],
          true,
        ),
      );
      expect(sent[0]!.text, locale).not.toBe(
        recipientSmsText("sms.failed", locale, s.tracking, "https://x"),
      );
    }
    // one parcel with a try left keeps the invitation
    const open = await seed({
      locale: "en",
      parcels: [
        { status: "delivery_failed", attempts: 2, failedHoursAgo: 1 },
        { status: "delivery_failed", attempts: 1, failedHoursAgo: 1 },
      ],
    });
    await failedEvent(open, open.parcels[0]!, randomUUID());
    expect((await send(open))[0]!.text).toMatch(/window/);
  });

  it("SUI-04 delivery: delivered or partially delivered writes one row, once for the order, in the order's language", async () => {
    const s = await seed({ locale: "ar", orderStatus: "in_transit" });
    await orderTo(s, "in_transit", "partially_delivered");
    expect(await rows(s, "sms.delivered")).toBe(1);
    await orderTo(s, "partially_delivered", "delivered"); // the rest is delivered later: still one SMS
    expect(await rows(s, "sms.delivered")).toBe(1);
    expect((await notice(s, "sms.delivered"))!.text).toBe(
      `Apex Delivery: تم تسليم الطرد ${s.tracking}.`,
    );
    const whole = await seed({ orderStatus: "in_transit" });
    await orderTo(whole, "in_transit", "delivered");
    expect(await rows(whole, "sms.delivered")).toBe(1);
  });

  it("SUI-04 the driver left and delivered: no SMS leaves, the rows are closed and emptied at once", async () => {
    const s = await seed({ orderStatus: "in_transit" });
    await accepted(s);
    await orderTo(s, "in_transit", "delivered");
    const ids = (
      await q("select id from core.outbox where payload->>'order_id' = $1", [s.order])
    ).rows.map((r) => r.id as string);
    expect(ids).toHaveLength(2);
    const sender = new CaptureSms();
    await runRecipientSms(workerDb, sender, WEB);
    expect(sender.sent.filter((m) => m.phone === s.phone)).toEqual([]);
    const closed = await q(
      "select 1 from core.outbox where id = any($1) and processed_at is not null and payload = '{}'::jsonb",
      [ids],
    );
    expect(closed.rows).toHaveLength(2);
  });

  it("SUI-04 no SMS for returned, lost or canceled orders", async () => {
    for (const [from, to] of [
      ["in_transit", "returned"],
      ["in_transit", "lost"],
      ["received", "canceled"],
    ] as const) {
      const s = await seed();
      await orderTo(s, from, to);
      expect(await allRows(s)).toEqual([]);
    }
  });

  it("T50 SUI-04 R904: the language is the order's at send time, after the recipient switched it on the link (SUI-03)", async () => {
    const s = await seed({ locale: "fr", parcels: [failed(0)] });
    await failedEvent(s, s.parcels[0]!, randomUUID());
    await q(`update core.orders set recipient_locale = 'en' where id = $1`, [s.order]); // what recipient_link_apply does
    const sent = await send(s);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toMatch(/window/);
  });

  it("SUI-04 a closed account gets nothing: the row is closed, emptied, and no SMS leaves", async () => {
    const s = await seed({ closed: true, parcels: [failed(0)] });
    await failedEvent(s, s.parcels[0]!, randomUUID());
    expect(await rows(s, "sms.failed")).toBe(1);
    expect(await send(s)).toEqual([]);
    expect(await rows(s, "sms.failed")).toBe(0);
    const row = await one(
      `select payload, processed_at from core.outbox where payload = '{}'::jsonb and topic = 'sms.failed' limit 1`,
    );
    expect(row.processed_at).not.toBeNull();
  });

  it("SUI-04 the pass sends once: a second pass finds nothing, and the row holds the order id only (no phone, no text)", async () => {
    const s = await seed({ parcels: [failed(0)] });
    await failedEvent(s, s.parcels[0]!, randomUUID());
    const [pending] = await allRows(s);
    expect(Object.keys(pending!.payload)).toEqual(["order_id"]);
    expect(await send(s)).toHaveLength(1);
    expect(await send(s)).toHaveLength(0);
  });
});

const failed = (hours: number | null, attempts = 1) => ({
  status: "delivery_failed",
  attempts,
  failedHoursAgo: hours,
});
const returns = () => runRecipientReturns(workerDb);
const parcelState = async (id: string) =>
  (await one(`select status from core.parcels where id = $1`, [id])).status as string;

describe("T12 R503 SUI-04: a parcel the recipient did not answer for within 24 h goes back", () => {
  it("T12 R503 after 24 h with a try left and no chosen window: the parcel is `returning`, one system status event, the order stays `in_transit`", async () => {
    const s = await seed({ orderStatus: "in_transit", parcels: [failed(25)] });
    await returns();
    expect(await parcelState(s.parcels[0]!)).toBe("returning");
    const ev = await q(
      `select actor_id, from_status, to_status, reason_note from core.status_events where subject_id = $1 and to_status = 'returning'`,
      [s.parcels[0]],
    );
    expect(ev.rows).toHaveLength(1);
    expect(ev.rows[0].actor_id).toBeNull();
    expect(ev.rows[0].from_status).toBe("delivery_failed");
    expect(ev.rows[0].reason_note).toBeTruthy();
    expect((await one(`select status from core.orders where id = $1`, [s.order])).status).toBe(
      "in_transit",
    );
  });

  it("T12 R503 not before 24 h: a failure 23 h ago is left alone", async () => {
    const s = await seed({ orderStatus: "in_transit", parcels: [failed(23)] });
    await returns();
    expect(await parcelState(s.parcels[0]!)).toBe("delivery_failed");
  });

  it("T12 R503 a parcel with a chosen window is left to dispatch, even after 24 h", async () => {
    const s = await seed({ orderStatus: "in_transit", parcels: [failed(30)] });
    const failure = (
      await one(`select id from core.mission_failures where parcel_id = $1`, [s.parcels[0]])
    ).id;
    await q(
      `insert into core.recipient_slot_choices (parcel_id, failure_id, start_at, end_at, chosen_at)
       values ($1, $2, now() + interval '1 hour', now() + interval '3 hours', now())`,
      [s.parcels[0], failure],
    );
    await returns();
    expect(await parcelState(s.parcels[0]!)).toBe("delivery_failed");
  });

  it("T12 R503 a parcel with no try left (attempts 2) is not touched: that is the staff flow", async () => {
    const s = await seed({ orderStatus: "in_transit", parcels: [failed(48, 2)] });
    await returns();
    expect(await parcelState(s.parcels[0]!)).toBe("delivery_failed");
  });

  it("T12 R503 idempotent: a second pass writes no event, and a parcel staff already moved is left alone", async () => {
    const s = await seed({ orderStatus: "in_transit", parcels: [failed(25), failed(25)] });
    await q(`update core.parcels set status = 'at_depot' where id = $1`, [s.parcels[1]]); // staff retried it
    await returns();
    await returns();
    expect(await parcelState(s.parcels[0]!)).toBe("returning");
    expect(await parcelState(s.parcels[1]!)).toBe("at_depot");
    const n = await one(
      `select count(*)::int as n from core.status_events where subject_id = $1 and to_status = 'returning'`,
      [s.parcels[0]],
    );
    expect(n.n).toBe(1);
  });
});

describe("R503 GH-335: each parcel of the return pass has its own transaction", () => {
  it("R503 GH-335: app.role is still `worker` when the second parcel moves", async () => {
    const s = await seed({ orderStatus: "in_transit", parcels: [failed(25), failed(25)] });
    await q(`create table public.seen_role (parcel uuid, role text)`);
    await q(`create function public.see_role() returns trigger language plpgsql security definer as $$
      begin insert into public.seen_role values (new.id, current_setting('app.role', true)); return new; end $$`);
    await q(`create trigger see_role after update of status on core.parcels
      for each row execute function public.see_role()`);
    try {
      await returns();
      const seen = await q(`select role from public.seen_role where parcel = any($1)`, [s.parcels]);
      expect(seen.rows.map((r) => r.role)).toEqual(["worker", "worker"]);
    } finally {
      await q(`drop trigger see_role on core.parcels`);
      await q(`drop function public.see_role()`);
      await q(`drop table public.seen_role`);
    }
  });
});

describe("SUI-04 R501 T12 the recipient hears each moment once, through the real routes", () => {
  it("SUI-04 accept, deliveryFailed on 2 parcels (and its replay), a retry and the proofs: one row per moment and per step, an SMS for the failure only", async () => {
    const env = await startDelivery();
    const worker = new Db(env.url("fastgo_worker"), 2);
    try {
      const d = await env.driver();
      const m1 = await env.arrivedWithCodes(d, 2);
      for (const p of m1.parcels) await env.setCode(p, "4821");
      const count = async (topic: string) =>
        (
          await env.one(
            `select count(*)::int as n from core.outbox where topic = $1 and payload->>'order_id' = $2`,
            [topic, m1.order],
          )
        ).n as number;
      expect([await count("sms.departure"), await count("sms.failed")]).toEqual([1, 0]);

      const entries = [] as Record<string, unknown>[];
      for (const p of m1.parcels)
        entries.push({
          parcel_id: p,
          reason_code: "recipientAbsent",
          photo_id: await env.photo(d.id, m1.mission),
          offline_failed_attempts: 0,
        });
      const eventId = randomUUID();
      const body = { type: "deliveryFailed", parcels: entries, event_id: eventId };
      const first = await env.event(d, m1.mission, body);
      expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
      const replay = await env.event(d, m1.mission, body);
      expect(replay.statusCode, JSON.stringify(replay.json())).toBe(200);
      expect([await count("sms.departure"), await count("sms.failed")]).toEqual([1, 1]);

      // staff retry both parcels; the second leg accepted is a second departure
      const ops = await env.staff("operations");
      for (const p of m1.parcels)
        expect(
          (await env.staffPost(ops, `/v1/parcels/${p}/retry`, { from: "delivery_failed" }))
            .statusCode,
        ).toBe(200);
      expect([await count("sms.departure"), await count("sms.failed")]).toEqual([1, 1]);
      const m2 = (
        await env.one(
          `insert into core.missions (order_id, driver_id, kind, status, offered_at) values ($1, $2, 'delivery', 'proposed', now()) returning id`,
          [m1.order, d.id],
        )
      ).id as string;
      expect((await env.accept(d, m2)).statusCode).toBe(200);
      expect([await count("sms.departure"), await count("sms.failed")]).toEqual([2, 1]);
      // the retry removed the codes of the first leg: the second departure made new ones (R401, #437)
      for (const p of m1.parcels) await env.setCode(p, "4821");
      env.clock.now += 30 * 60_000;
      expect((await env.event(d, m2, { type: "arrived" })).statusCode).toBe(200);
      for (const p of m1.parcels)
        expect((await env.proof(d, p, env.proofBody("4821"))).json().proof_status).toBe("verified");
      expect(
        (await env.one("select status from core.orders where id = $1", [m1.order])).status,
      ).toBe("delivered");
      expect([
        await count("sms.departure"),
        await count("sms.failed"),
        await count("sms.delivered"),
      ]).toEqual([2, 1, 1]);

      // the pass sends the failure (a try left: the window link); the departures and the delivery are closed without an SMS
      const sender = new CaptureSms();
      await runRecipientSms(worker, sender, WEB);
      const tracking = (
        await env.one("select tracking_number from core.orders where id = $1", [m1.order])
      ).tracking_number as string;
      const mine = sender.sent.filter((x) => x.text.includes(tracking));
      expect(mine).toHaveLength(1);
      expect(mine[0]!.text).toContain("/d/");
    } finally {
      await worker.close();
      await env.stop();
    }
  }, 240_000);
});

describe("R406 R903 GH-335: the send of the recipient SMS", () => {
  it("sms.failed holds no lock on the order: an edit's lock is given while the SMS is being sent", async () => {
    await q("delete from core.outbox");
    const s = await seed();
    await q("delete from core.outbox");
    await q("insert into core.outbox (topic, payload) values ($1, $2)", [
      "sms.failed",
      JSON.stringify({ order_id: s.order }),
    ]);
    const locks: string[] = [];
    class Locking extends SmsSender {
      override async send(): Promise<void> {
        // what editOrder takes, on another connection
        locks.push(
          await q("select 1 from core.orders where id = $1 for no key update nowait", [
            s.order,
          ]).then(
            () => "given",
            (e: { code: string }) => e.code,
          ),
        );
      }
    }
    expect(await runRecipientSms(workerDb, new Locking(), WEB)).toBe(1);
    expect(locks).toEqual(["given"]);
  });
});

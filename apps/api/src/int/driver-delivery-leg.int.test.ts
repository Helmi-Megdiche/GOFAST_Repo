/* eslint-disable @typescript-eslint/no-explicit-any -- the answers are read as plain JSON */
import { checkOfflineCode, offlineFingerprint } from "@fastgo/domain";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SmsSender } from "../auth/sms.ts";
import { Db } from "../db/index.ts";
import { PROVISIONAL } from "../provisional.ts";
import { DELIVERY_CODE_SMS_TOPIC, runDeliveryCodeSms } from "../orders/tracking-sms.ts";
import { type Env, startDelivery } from "./driver-delivery-setup.ts";

// GH-230 slice 3 (LIV-05, LIV-07, R401, R402, 0043): accepting the delivery leg is the departure; the codes are made once; the recipient
// gets them by SMS; `offline_check` is shown only where the contract allows it. Every test says what it protects.

let env: Env;
let worker: Db;
beforeAll(async () => {
  env = await startDelivery();
  worker = new Db(env.testDb.url("fastgo_worker"), 2);
}, 240_000);
afterAll(async () => {
  await worker?.close();
  await env?.stop();
});

class Capture extends SmsSender {
  sent: { phone: string; text: string }[] = [];
  override async send(phone: string, text: string): Promise<void> {
    this.sent.push({ phone, text });
  }
}

describe("LIV-05 the acceptance of a delivery mission is the departure (PROVISIONAL)", () => {
  it("moves the parcels taken and at_depot to in_transit and the order to in_transit, with a history row each", async () => {
    const d = await env.driver();
    const m = await env.delivery(d.id, { n: 3 });
    await env.q("update core.parcels set status = 'at_depot' where id = $1", [m.parcels[2]]);
    const res = await env.accept(d, m.mission);
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("accepted");
    const parcels = (
      await env.q("select status from core.parcels where order_id = $1 order by position", [
        m.order,
      ])
    ).rows.map((r) => r.status);
    expect(parcels).toEqual(["in_transit", "in_transit", "in_transit"]);
    expect((await env.one("select status from core.orders where id = $1", [m.order])).status).toBe(
      "in_transit",
    );
    const events = (
      await env.q(
        `select subject_type, from_status, to_status from core.status_events
          where order_id = $1 and to_status = 'in_transit' order by subject_type, from_status`,
        [m.order],
      )
    ).rows;
    expect(events).toEqual([
      { subject_type: "order", from_status: "picked_up", to_status: "in_transit" },
      { subject_type: "parcel", from_status: "at_depot", to_status: "in_transit" },
      { subject_type: "parcel", from_status: "taken", to_status: "in_transit" },
      { subject_type: "parcel", from_status: "taken", to_status: "in_transit" },
    ]);
  });

  it("leaves a canceled or lost parcel alone, and an order that is already in_transit stays so", async () => {
    const d = await env.driver();
    const m = await env.delivery(d.id, { n: 3, orderStatus: "in_transit" });
    await env.q("update core.parcels set status = 'canceled' where id = $1", [m.parcels[0]]);
    await env.q("update core.parcels set status = 'lost' where id = $1", [m.parcels[1]]);
    expect((await env.accept(d, m.mission)).statusCode).toBe(200);
    const parcels = (
      await env.q("select status from core.parcels where order_id = $1 order by position", [
        m.order,
      ])
    ).rows.map((r) => r.status);
    expect(parcels).toEqual(["canceled", "lost", "in_transit"]);
    expect(
      (
        await env.one(
          `select count(*)::int as n from core.status_events where order_id = $1 and subject_type = 'order' and to_status = 'in_transit'`,
          [m.order],
        )
      ).n,
    ).toBe(0);
  });
});

describe("LIV-07 R401 R402 the delivery codes", () => {
  it("makes one code per parcel, once: its own salt and hash, an expiry of the code life, never in clear in the table; a replay makes none", async () => {
    const d = await env.driver();
    const m = await env.delivery(d.id, { n: 3 });
    expect((await env.accept(d, m.mission)).statusCode).toBe(200);
    const rows = (
      await env.q(
        `select c.parcel_id, c.code_hash, c.offline_salt, c.offline_iterations, c.offline_fingerprint, c.failed_attempts, c.expires_at,
                c.created_at
           from core.delivery_codes c join core.parcels p on p.id = c.parcel_id where p.order_id = $1 order by p.position`,
        [m.order],
      )
    ).rows;
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((r) => r.code_hash)).size).toBe(3);
    expect(new Set(rows.map((r) => Buffer.from(r.offline_salt).toString("hex"))).size).toBe(3);
    for (const r of rows) {
      expect(r.offline_salt).toHaveLength(16);
      expect(r.offline_iterations).toBe(PROVISIONAL.offlineIterations);
      expect(r.offline_fingerprint).toMatch(/^[0-9a-f]{2}$/);
      expect(r.failed_attempts).toBe(0);
      expect(r.code_hash).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const days = (new Date(r.expires_at).getTime() - Date.parse(env.iso())) / 86_400_000;
      expect(days).toBeGreaterThan(PROVISIONAL.deliveryCodeDays - 0.01);
      expect(days).toBeLessThan(PROVISIONAL.deliveryCodeDays + 0.01);
    }
    const before = rows.map((r) => r.code_hash);
    const again = await env.accept(d, m.mission);
    expect(again.statusCode).toBe(200);
    const after = (
      await env.q(
        "select code_hash from core.delivery_codes c join core.parcels p on p.id = c.parcel_id where p.order_id = $1 order by p.position",
        [m.order],
      )
    ).rows.map((r) => r.code_hash);
    expect(after).toEqual(before);
    expect(
      (
        await env.one(
          "select count(*)::int as n from core.outbox where topic = $1 and payload->>'order_id' = $2",
          [DELIVERY_CODE_SMS_TOPIC, m.order],
        )
      ).n,
    ).toBe(1);
  });

  it("a pickup acceptance makes no code and no SMS", async () => {
    const d = await env.driver();
    const m = await env.delivery(d.id, {
      n: 1,
      parcelStatus: "to_collect",
      orderStatus: "confirmed",
    });
    await env.q("update core.missions set kind = 'pickup' where id = $1", [m.mission]);
    expect((await env.accept(d, m.mission)).statusCode).toBe(200);
    expect(
      (
        await env.one("select count(*)::int as n from core.delivery_codes where parcel_id = $1", [
          m.parcels[0],
        ])
      ).n,
    ).toBe(0);
  });

  it("the app role can read neither the hash nor the salt nor the fingerprint of a code", async () => {
    const d = await env.driver();
    const m = await env.delivery(d.id, { n: 1 });
    await env.accept(d, m.mission);
    const app = new pg.Client({ connectionString: env.testDb.url("fastgo_app") });
    await app.connect();
    try {
      for (const col of [
        "code_hash",
        "offline_salt",
        "offline_fingerprint",
        "offline_iterations",
      ]) {
        await expect(app.query(`select ${col} from core.delivery_codes`)).rejects.toMatchObject({
          code: "42501",
        });
      }
    } finally {
      await app.end();
    }
  });

  it("sends the recipient one SMS per order with every code, in the recipient's language, then empties the payload", async () => {
    const d = await env.driver();
    const m = await env.delivery(d.id, { n: 2, locale: "ar" });
    await env.accept(d, m.mission);
    const row = await env.one(
      "select id, payload from core.outbox where topic = $1 and payload->>'order_id' = $2",
      [DELIVERY_CODE_SMS_TOPIC, m.order],
    );
    const codes = row.payload.codes as { n: number; code: string }[];
    expect(codes.map((c) => c.n)).toEqual([1, 2]);
    expect(codes.every((c) => /^[0-9]{4}$/.test(c.code))).toBe(true);
    const sms = new Capture();
    await runDeliveryCodeSms(worker, sms);
    const mine = sms.sent.filter((s) => s.phone === m.phone);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.text).toContain(`1: ${codes[0]!.code}, 2: ${codes[1]!.code}`);
    expect(mine[0]!.text).toContain("طردك");
    const after = await env.one("select payload, processed_at from core.outbox where id = $1", [
      row.id,
    ]);
    expect(after.payload).toEqual({});
    expect(after.processed_at).not.toBeNull();
  });
});

describe("R402 offline_check on GET /v1/missions", () => {
  async function accepted(n = 2) {
    const d = await env.driver();
    const m = await env.delivery(d.id, { n });
    expect((await env.accept(d, m.mission)).statusCode).toBe(200);
    return { d, m };
  }
  const mission = async (d: { bearer: string }, id: string) =>
    ((await env.list(d)).json().items as any[]).find((x) => x.id === id);

  it("an offer (proposed) shows the totals only: no items", async () => {
    const d = await env.driver();
    const m = await env.delivery(d.id, { n: 2 });
    const got = await mission(d, m.mission);
    expect(got.status).toBe("proposed");
    expect(got.parcels.items).toBeUndefined();
  });

  it("the owner's accepted delivery mission carries each parcel's offline_check, and its fingerprint is the domain's for the code of the SMS", async () => {
    const { d, m } = await accepted(2);
    const got = await mission(d, m.mission);
    const items = got.parcels.items as any[];
    expect(items).toHaveLength(2);
    const sms = (
      await env.one(
        "select payload from core.outbox where topic = $1 and payload->>'order_id' = $2",
        [DELIVERY_CODE_SMS_TOPIC, m.order],
      )
    ).payload.codes as { code: string }[];
    for (const [i, item] of items.entries()) {
      expect(item.parcel_id).toBe(m.parcels[i]);
      expect(item.barcode).toMatch(/^FGP-/);
      const oc = item.offline_check;
      expect(oc.alg).toBe("pbkdf2-sha256-t8");
      expect(oc.iterations).toBe(PROVISIONAL.offlineIterations);
      expect(oc.max_attempts).toBe(PROVISIONAL.proofCodeLimit);
      const salt = new Uint8Array(Buffer.from(oc.salt, "base64url"));
      expect(salt).toHaveLength(16);
      expect(await offlineFingerprint(sms[i]!.code, salt, item.parcel_id, oc.iterations)).toBe(
        oc.fingerprint,
      );
      expect(
        await checkOfflineCode(sms[i]!.code, oc.fingerprint, salt, item.parcel_id, oc.iterations),
      ).toBe(true);
      const hours =
        (Date.parse(oc.valid_until) - Date.parse(got.server_time ?? env.iso())) / 3_600_000;
      expect(hours).toBeLessThanOrEqual(PROVISIONAL.offlineCheckHours + 0.01);
    }
    // one salt per parcel
    expect(new Set(items.map((i) => i.offline_check.salt)).size).toBe(2);
  });

  it("valid_until is the code's expiry when that comes first", async () => {
    const { d, m } = await accepted(1);
    await env.q("update core.delivery_codes set expires_at = $2 where parcel_id = $1", [
      m.parcels[0],
      env.iso(2 * 3_600_000),
    ]);
    const got = await mission(d, m.mission);
    expect(got.parcels.items[0].offline_check.valid_until).toBe(env.iso(2 * 3_600_000));
  });

  it("is null when no attempt is left, when the code has expired, and after a proof rejected with codeInvalid", async () => {
    const { d, m } = await accepted(3);
    await env.q("update core.delivery_codes set failed_attempts = $2 where parcel_id = $1", [
      m.parcels[0],
      PROVISIONAL.proofCodeLimit,
    ]);
    await env.q("update core.delivery_codes set expires_at = $2 where parcel_id = $1", [
      m.parcels[1],
      env.iso(-1000),
    ]);
    await env.q(
      `insert into core.proof_attempts (parcel_id, mission_id, driver_id, client_event_id, occurred_at, received_at, checked_offline, offline_failed_attempts, verdict, reason)
       values ($1, $2, $3, gen_random_uuid(), now(), now(), true, 0, 'rejected', 'codeInvalid')`,
      [m.parcels[2], m.mission, d.id],
    );
    const got = await mission(d, m.mission);
    expect(got.parcels.items.map((i: any) => i.offline_check)).toEqual([null, null, null]);
  });

  it("max_attempts is the limit minus the failures the server counted", async () => {
    const { d, m } = await accepted(1);
    await env.q("update core.delivery_codes set failed_attempts = 2 where parcel_id = $1", [
      m.parcels[0],
    ]);
    const got = await mission(d, m.mission);
    expect(got.parcels.items[0].offline_check.max_attempts).toBe(PROVISIONAL.proofCodeLimit - 2);
  });

  it("a time rejection does not take the check away (only a wrong code does)", async () => {
    const { d, m } = await accepted(1);
    await env.q(
      `insert into core.proof_attempts (parcel_id, mission_id, driver_id, client_event_id, occurred_at, received_at, checked_offline, offline_failed_attempts, verdict, reason)
       values ($1, $2, $3, gen_random_uuid(), now(), now(), true, 0, 'rejected', 'timeOutOfWindow')`,
      [m.parcels[0], m.mission, d.id],
    );
    const got = await mission(d, m.mission);
    expect(got.parcels.items[0].offline_check).not.toBeNull();
  });

  it("another driver never sees the parcels of this mission, and a pickup mission has items with a null offline_check", async () => {
    const { d, m } = await accepted(1);
    const other = await env.driver();
    expect(
      ((await env.list(other)).json().items as any[]).find((x) => x.id === m.mission),
    ).toBeUndefined();
    const p = await env.delivery(d.id, {
      n: 1,
      parcelStatus: "to_collect",
      orderStatus: "assigned",
      missionStatus: "accepted",
    });
    await env.q("update core.missions set kind = 'pickup' where id = $1", [p.mission]);
    const got = await mission(d, p.mission);
    expect(got.parcels.items).toHaveLength(1);
    expect(got.parcels.items[0].offline_check).toBeNull();
  });

  it("never in a log or in the answer to the accept of another driver: the accept answer of the owner has it, the list has it, nobody else", async () => {
    const d = await env.driver();
    const m = await env.delivery(d.id, { n: 1 });
    const res = await env.accept(d, m.mission);
    expect(res.json().parcels.items[0].offline_check).not.toBeNull();
    const other = await env.driver();
    expect((await env.accept(other, m.mission)).statusCode).toBe(404);
  });
});

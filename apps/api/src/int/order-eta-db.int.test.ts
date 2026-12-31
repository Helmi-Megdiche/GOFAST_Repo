import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Db } from "../db/index.ts";
import type { Actor } from "../http/session.ts";
import { OrdersRepo } from "../orders/orders.repo.ts";
import { seedMerchants, startTestDb, type TestDb } from "./harness.ts";

// GH-272 SUI-01: the promised time (`eta_at`, migration 0051) on public tracking, in the order detail and in the list, and the `late` filter.
// Express = first `picked_up` + 12 h; Standard = the next Africa/Tunis midnight (UTC+1 in December); scheduled = the end of the delivery slot.
// Real Postgres, real RLS, the logins of the app. The API clock is passed as `at` (RV-08), nothing sleeps. All names and phones are fake.

let db: TestDb;
let ids: Awaited<ReturnType<typeof seedMerchants>>;
let appDb: Db;
let orders: OrdersRepo;
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);
const one = async (text: string, values: unknown[] = []) => (await q(text, values)).rows[0];
const staff: Actor = { userId: "", accountId: "", role: "agent" };
const merchantA: Actor = { userId: "", accountId: "", role: "merchant" };
let zone1: string;
let zone2: string;
const AT = new Date("2026-12-15T10:00:00.000Z");
const PICKED_UP = "2026-12-15T08:00:00.000Z"; // 09:00 in Tunis

let seq = 0;
type NewOrder = {
  status?: string;
  service?: "express" | "standard" | "scheduled";
  pickedUpAt?: string;
  slotEnd?: string;
};
async function newOrder(o: NewOrder = {}): Promise<{ id: string; tracking: string }> {
  seq += 1;
  const id = randomUUID();
  const recipient = randomUUID();
  const tracking = `FG-E${String(seq).padStart(3, "0")}-0000`;
  await q(
    `insert into core.recipients (id, owner_company_id, name, phone_e164) values ($1, $2, 'Destinataire Test', '+21620100099')`,
    [recipient, ids.companyA],
  );
  const service = o.service ?? "express";
  await q(
    `insert into core.orders (id, tracking_number, owner_company_id, created_by, service, payment_mode, freight_payer, total_millimes,
       pickup_address_id, recipient_id, status, sender_name, sender_phone, pickup_slot_start, pickup_slot_end, departure_zone_id, arrival_zone_id,
       delivery_slot_start, delivery_slot_end)
     values ($1, $2, $3, $4, $5, 'cashPickup', 'sender', 5000, $6, $7, $8, 'Expediteur Test', '+21620100001', now(), now() + interval '2 hours', $9, $10,
       $11::timestamptz - interval '2 hours', $11::timestamptz)`,
    [
      id,
      tracking,
      ids.companyA,
      ids.userA,
      service,
      ids.addressA,
      recipient,
      o.status ?? "picked_up",
      zone1,
      zone2,
      service === "scheduled" ? (o.slotEnd ?? "2026-12-17T16:00:00.000Z") : null,
    ],
  );
  if (o.pickedUpAt)
    await q(
      `insert into core.status_events (order_id, subject_type, subject_id, to_status, occurred_at) values ($1, 'order', $1, 'picked_up', $2)`,
      [id, o.pickedUpAt],
    );
  return { id, tracking };
}

const tracking = async (number: string) =>
  (
    (await appDb.withNoActor((tx) => tx.execute(sql`select core.tracking(${number}, 'fr') as t`)))
      .rows[0] as { t: Record<string, unknown> }
  ).t;
const listed = async (late?: boolean) => {
  const page = await orders.list(staff, {
    limit: 100,
    staff: { at: AT, ...(late === undefined ? {} : { late }) },
  });
  if (page === "badCursor") throw new Error("bad cursor");
  return page.items;
};

beforeAll(async () => {
  db = await startTestDb();
  ids = await seedMerchants(db);
  appDb = new Db(db.url("fastgo_app"), 6);
  orders = new OrdersRepo(appDb);
  Object.assign(merchantA, { userId: ids.userA, accountId: ids.companyA });
  const staffId = (
    await one(
      "insert into core.accounts (kind, role, full_name) values ('staff', 'agent', 'Test agent') returning id",
    )
  ).id as string;
  Object.assign(staff, { userId: staffId, accountId: staffId });
  const zones = (await q("select id from core.zones order by id limit 2")).rows;
  zone1 = zones[0].id;
  zone2 = zones[1].id;
}, 240_000);
afterAll(async () => {
  await appDb?.close();
  await db?.stop();
});

describe("SUI-01 GH-272: eta_at on public tracking (core.tracking)", () => {
  it("SUI-01 GH-272 express after pickup: first picked_up + 12 h", async () => {
    const o = await newOrder({ service: "express", pickedUpAt: PICKED_UP });
    expect((await tracking(o.tracking)).eta_at).toBe("2026-12-15T20:00:00.000Z");
  });

  it("SUI-01 GH-272 the first picked_up counts, not a later one", async () => {
    const o = await newOrder({ service: "express", pickedUpAt: PICKED_UP });
    await q(
      `insert into core.status_events (order_id, subject_type, subject_id, to_status, occurred_at) values ($1, 'order', $1, 'picked_up', '2026-12-15T09:00:00.000Z')`,
      [o.id],
    );
    expect((await tracking(o.tracking)).eta_at).toBe("2026-12-15T20:00:00.000Z");
  });

  it("SUI-01 GH-272 standard after pickup: the next Tunis midnight (23:00Z in winter)", async () => {
    const o = await newOrder({ service: "standard", pickedUpAt: PICKED_UP });
    expect((await tracking(o.tracking)).eta_at).toBe("2026-12-15T23:00:00.000Z");
    // 23:30 UTC is already the next day in Tunis (00:30): the promise is the midnight after that
    const late = await newOrder({ service: "standard", pickedUpAt: "2026-12-15T23:30:00.000Z" });
    expect((await tracking(late.tracking)).eta_at).toBe("2026-12-16T23:00:00.000Z");
  });

  it("SUI-01 GH-272 scheduled: the end of the delivery slot, with or without a pickup", async () => {
    const o = await newOrder({ service: "scheduled", slotEnd: "2026-12-17T16:00:00.000Z" });
    expect((await tracking(o.tracking)).eta_at).toBe("2026-12-17T16:00:00.000Z");
  });

  it("SUI-01 GH-272 before the pickup there is no promise (express and standard): null", async () => {
    const e = await newOrder({ service: "express", status: "confirmed" });
    const s = await newOrder({ service: "standard", status: "confirmed" });
    expect((await tracking(e.tracking)).eta_at).toBeNull();
    expect((await tracking(s.tracking)).eta_at).toBeNull();
  });

  it("SUI-01 GH-272 R405: still the same keys and nothing personal", async () => {
    const o = await newOrder({ service: "express", pickedUpAt: PICKED_UP });
    const t = await tracking(o.tracking);
    expect(Object.keys(t).sort()).toEqual([
      "eta_at",
      "eta_from",
      "from_city",
      "history",
      "parcel_count",
      "parcel_outcomes",
      "status",
      "to_city",
    ]);
    const text = JSON.stringify(t);
    expect(text).not.toMatch(/\+216|Expediteur|Destinataire|5000/);
  });
});

describe("SUI-01 GH-272: eta_at in the order list and detail, and the late filter", () => {
  let pastOpen: { id: string; tracking: string };
  let pastDelivered: { id: string; tracking: string };
  let noEta: { id: string; tracking: string };
  let futureOpen: { id: string; tracking: string };

  beforeAll(async () => {
    pastOpen = await newOrder({ service: "express", pickedUpAt: "2026-12-10T08:00:00.000Z" });
    pastDelivered = await newOrder({
      service: "express",
      status: "delivered",
      pickedUpAt: "2026-12-10T08:00:00.000Z",
    });
    noEta = await newOrder({ service: "express", status: "confirmed" });
    futureOpen = await newOrder({ service: "standard", pickedUpAt: PICKED_UP });
  });

  it("SUI-01 GH-272 late=true keeps an open order whose ETA is past, drops a delivered one, a null ETA and a future ETA", async () => {
    const late = (await listed(true)).map((i) => i.tracking_number);
    expect(late).toContain(pastOpen.tracking);
    expect(late).not.toContain(pastDelivered.tracking);
    expect(late).not.toContain(noEta.tracking);
    expect(late).not.toContain(futureOpen.tracking);
  });

  it("SUI-01 GH-272 late absent (or false) keeps every order", async () => {
    for (const late of [undefined, false]) {
      const all = (await listed(late)).map((i) => i.tracking_number);
      expect(all).toEqual(
        expect.arrayContaining([
          pastOpen.tracking,
          pastDelivered.tracking,
          noEta.tracking,
          futureOpen.tracking,
        ]),
      );
    }
  });

  it("SUI-01 GH-272 list eta_at, detail eta_at (staff and owner) and tracking eta_at are the same instant", async () => {
    const items = await listed();
    for (const o of [pastOpen, pastDelivered, noEta, futureOpen]) {
      const fromTracking = (await tracking(o.tracking)).eta_at;
      expect(items.find((i) => i.tracking_number === o.tracking)?.eta_at).toBe(fromTracking);
      expect((await orders.get(staff, o.id))?.eta_at).toBe(fromTracking);
      expect((await orders.get(merchantA, o.id))?.eta_at).toBe(fromTracking);
    }
    expect((await orders.get(staff, pastOpen.id))?.eta_at).toBe("2026-12-10T20:00:00.000Z");
    expect((await orders.get(staff, noEta.id))?.eta_at).toBeNull();
  });
});

describe("SUI-01 R503 fault 52: the expected time after a failed delivery (core.expected_at, 0210)", () => {
  const FIRST = "2026-12-15T14:00:00.000Z";
  const WINDOW = "2026-12-16T09:00:00.000Z"; // 10:00 in Tunis, the day after
  const PROMISE = "2026-12-15T23:00:00.000Z";
  // The rows a failure points at (mission, photo, driver) say nothing here: the keys are left unchecked.
  const unchecked = async (text: string, values: unknown[]) => {
    await q("begin");
    await q("set local session_replication_role = replica");
    await q(text, values);
    await q("commit");
  };
  async function parcel(order: string, position: number, status: string): Promise<string> {
    const id = randomUUID();
    await unchecked(
      `insert into core.parcels (id, order_id, position, size, weight_declared_g, proof_level, cod_millimes, status, attempts)
       values ($1, $2, $3, 'small', 800, 'codeOrPhotoWithPosition', 0, $4, 1)`,
      [id, order, position, status],
    );
    return id;
  }
  async function fail(order: string, parcelId: string, at: string): Promise<string> {
    const id = randomUUID();
    await unchecked(
      `insert into core.mission_failures (id, order_id, mission_id, parcel_id, driver_id, client_event_id, reason_code, photo_id, occurred_at, received_at)
       values ($1, $2, gen_random_uuid(), $3, gen_random_uuid(), gen_random_uuid(), 'recipientAbsent', gen_random_uuid(), $4, $4)`,
      [id, order, parcelId, at],
    );
    return id;
  }
  const pick = (parcelId: string, failure: string, end: string) =>
    q(
      `insert into core.recipient_slot_choices (parcel_id, failure_id, start_at, end_at, chosen_at)
       values ($1, $2, $3::timestamptz - interval '2 hours', $3::timestamptz, now())
       on conflict (parcel_id) do update set failure_id = excluded.failure_id, start_at = excluded.start_at, end_at = excluded.end_at`,
      [parcelId, failure, end],
    );
  const standard = () =>
    newOrder({ service: "standard", status: "in_transit", pickedUpAt: PICKED_UP });
  const span = (o: unknown) => {
    const { eta_from, eta_at } = o as { eta_from: string | null; eta_at: string | null };
    return [eta_from, eta_at];
  };
  /** The two hours before the end: the window as `pick` writes it. */
  const windowTo = (end: string) => [new Date(Date.parse(end) - 2 * 3_600_000).toISOString(), end];
  /** The times each reader gets: the public page, the owner's detail, the staff's detail and list. */
  const read = async (o: { id: string; tracking: string }) => ({
    tracking: span(await tracking(o.tracking)),
    owner: span(await orders.get(merchantA, o.id)),
    staff: span(await orders.get(staff, o.id)),
    list: span((await listed()).find((i) => i.tracking_number === o.tracking)),
  });
  const all = (s: (string | null)[]) => ({ tracking: s, owner: s, staff: s, list: s });
  const none = [null, null];
  const unknown = {
    tracking: none,
    owner: none,
    staff: [null, PROMISE],
    list: [null, PROMISE],
  };

  it("SUI-01 R503 the window the recipient picked replaces the promise, before and after the new try", async () => {
    const o = await standard();
    const p = await parcel(o.id, 1, "delivery_failed");
    await pick(p, await fail(o.id, p, FIRST), WINDOW);
    expect(await read(o)).toEqual(all(windowTo(WINDOW)));
    await q("update core.parcels set status = 'at_depot' where id = $1", [p]);
    expect(await read(o)).toEqual(all(windowTo(WINDOW)));
  });

  it("SUI-01 R503 no window picked: no time for the customer, the promise for staff", async () => {
    const o = await standard();
    await fail(o.id, await parcel(o.id, 1, "at_depot"), FIRST);
    expect(await read(o)).toEqual(unknown);
  });

  it("SUI-01 R503 a window picked for an earlier failure no longer counts", async () => {
    const o = await standard();
    const p = await parcel(o.id, 1, "delivery_failed");
    await pick(p, await fail(o.id, p, FIRST), WINDOW);
    await fail(o.id, p, WINDOW);
    expect(await read(o)).toEqual(unknown);
  });

  it("SUI-01 R503 two failed parcels: the latest window once both have one", async () => {
    const o = await standard();
    const [a, b] = [await parcel(o.id, 1, "at_depot"), await parcel(o.id, 2, "at_depot")];
    const [fa, fb] = [await fail(o.id, a, FIRST), await fail(o.id, b, FIRST)];
    await pick(a, fa, WINDOW);
    expect(await read(o)).toEqual(unknown);
    await pick(b, fb, "2026-12-17T11:00:00.000Z");
    expect(await read(o)).toEqual(all(windowTo("2026-12-17T11:00:00.000Z")));
  });

  it("SUI-01 R503 a parcel that no longer comes says nothing: the promise stays", async () => {
    for (const status of ["returning", "returned", "lost", "handed_over"]) {
      const o = await standard();
      await fail(o.id, await parcel(o.id, 1, status), FIRST);
      expect(await read(o), status).toEqual(all([null, PROMISE]));
    }
  });

  it("SUI-01 a scheduled order says its whole delivery slot, until a window is picked", async () => {
    const o = await newOrder({ service: "scheduled", status: "in_transit", slotEnd: WINDOW });
    const p = await parcel(o.id, 1, "in_transit");
    expect(await read(o)).toEqual(all(windowTo(WINDOW)));
    const failure = await fail(o.id, p, "2026-12-16T09:30:00.000Z");
    // staff keep the promise, which is the slot
    expect(await read(o)).toEqual({
      ...unknown,
      staff: windowTo(WINDOW),
      list: windowTo(WINDOW),
    });
    await pick(p, failure, "2026-12-17T11:00:00.000Z");
    expect(await read(o)).toEqual(all(windowTo("2026-12-17T11:00:00.000Z")));
  });

  it("SUI-01 R503 late: not before the picked window ends; still late with no window", async () => {
    const past = { service: "express", status: "in_transit" } as const;
    const picked = await newOrder({ ...past, pickedUpAt: "2026-12-10T08:00:00.000Z" });
    const p = await parcel(picked.id, 1, "at_depot");
    await pick(p, await fail(picked.id, p, "2026-12-10T12:00:00.000Z"), WINDOW);
    const silent = await newOrder({ ...past, pickedUpAt: "2026-12-10T08:00:00.000Z" });
    await fail(silent.id, await parcel(silent.id, 1, "at_depot"), "2026-12-10T12:00:00.000Z");
    const late = (await listed(true)).map((i) => i.tracking_number);
    expect(late).not.toContain(picked.tracking);
    expect(late).toContain(silent.tracking);
    // The dashboard counts and names the same orders.
    const board = (
      await appDb.withActor(staff, (tx) =>
        tx.execute(sql`select core.dashboard('today', ${AT.toISOString()}::timestamptz) as d`),
      )
    ).rows[0] as { d: { counts: { late: number }; at_risk: { tracking_number: string }[] } };
    const risk = board.d.at_risk.map((r) => r.tracking_number);
    expect(risk).not.toContain(picked.tracking);
    expect(risk).toContain(silent.tracking);
    expect(board.d.counts.late).toBe(late.length);
  });
});

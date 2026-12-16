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
    (
      await appDb.withNoActor((tx) => tx.execute(sql`select core.tracking(${number}, 'fr') as t`))
    ).rows[0] as { t: Record<string, unknown> }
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

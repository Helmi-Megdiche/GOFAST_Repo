/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Db } from "../db/index.ts";
import { asApp } from "./cash-seed.ts";
import { ORIGIN, startDelivery, type Env, type Res } from "./driver-delivery-setup.ts";
import { readyDriver } from "./driver-ready.ts";
import { missionSeed } from "./mission-seed.ts";

// WA5 (migration 0202; BO-11, DR19, R501, R702 to R706, R407, PROVISIONAL): a driver disappears with parcels or cash. One act of Logistique or
// Admin ends the missions, marks the parcels to recover, declares the open cash as 0 and closes the access. Fake names, fake phones.

const HOUR = 3_600_000;
type Staff = { id: string; cookie: string };
type Driver = { id: string; bearer: string; device: string };
type Json = Record<string, any>;

let h: Env;
let seed: ReturnType<typeof missionSeed>;
let log: Staff;
let ops: Staff;
let db: Db;
beforeAll(async () => {
  h = await startDelivery({ reports: true });
  seed = missionSeed(() => h);
  log = await h.staff("logistics");
  ops = await h.staff("operations");
  db = new Db(h.url("fastgo_app"), 3);
}, 240_000);
afterAll(async () => {
  await db?.close().catch(() => undefined);
  await h?.stop();
});

const call = (method: "GET" | "POST", url: string, who: Staff, body?: unknown): Promise<Res> =>
  h.app.inject({
    method,
    url,
    remoteAddress: "10.28.0.1",
    ...(body === undefined ? {} : { payload: body as object }),
    headers: {
      cookie: `session=${who.cookie}`,
      origin: ORIGIN,
      ...(method === "POST" ? { "idempotency-key": randomUUID() } : {}),
    },
  }) as unknown as Promise<Res>;
const gone = (id: string, who = log, body: unknown = { reason: "Injoignable depuis hier" }) =>
  call("POST", `/v1/drivers/${id}/close-unreachable`, who, body);
const ok = (r: Res): Json => {
  expect(r.statusCode, JSON.stringify(r.json())).toBeLessThan(300);
  return r.json() as Json;
};
const refusal = (r: Res) => {
  const e = r.json().error;
  return [
    r.statusCode,
    ...e.fields.map((f: { name: string; reason: string }) => `${f.name}:${f.reason}`),
  ];
};
const rows = async (text: string, values: unknown[] = []) =>
  (await h.q(text, values)).rows as Json[];
const parcel = (id: string) =>
  h.one("select status, attempts, recover_from from core.parcels where id = $1", [id]);
const mission = (id: string) =>
  h.one("select status, end_reason from core.missions where id = $1", [id]);
const orderStatus = async (id: string) =>
  (await h.one("select status from core.orders where id = $1", [id])).status as string;
const account = async (id: string) =>
  (await h.one("select status from core.accounts where id = $1", [id])).status as string;
const audits = (entityId: string) =>
  rows(
    "select actor_id, actor_role, action, details from gestion.audit_events where entity_id = $1 order by at, ctid",
    [entityId],
  );
const count = async (text: string, values: unknown[] = []) =>
  Number((await h.one(`select count(*) as n from ${text}`, values)).n);

/** The finished pickup of an order: what makes `driver` the carrier of its `taken` parcels. */
const pickedBy = (order: string, driver: string) =>
  h.q(
    `insert into core.missions (order_id, driver_id, kind, status, offered_at, accepted_at, arrived_at, finished_at)
     values ($1, $2, 'pickup', 'finished', now() - interval '3 hours', now() - interval '3 hours', now() - interval '2 hours',
             now() - interval '2 hours')`,
    [order, driver],
  );
/** A delivery of `driver` that failed for `parcelId`, finished. */
async function failedBy(m: { order: string; mission: string; parcels: string[] }, driver: string) {
  await seed.finish(m.mission, { to: h.clock.now - HOUR });
  await seed.failed(m, driver, h.clock.now - HOUR);
}
/** A driver B who can be given a delivery now. */
async function ready(): Promise<Driver> {
  const d = await h.driver();
  await readyDriver(h.q, d.id, { seen: new Date(h.clock.now) });
  return d;
}

describe("WA5 BO-11 DR19: closing the access of a driver who disappeared, in each state of their work", () => {
  it("DR19: an offer not answered is taken back; the order waits; no parcel was theirs", async () => {
    const d = await h.driver();
    const m = await h.delivery(d.id, { parcelStatus: "at_depot" });
    const item = ok(await gone(d.id));
    expect(item).toMatchObject({ driver_id: d.id, access_closed_at: expect.any(String) });
    expect(await mission(m.mission)).toEqual({ status: "finished", end_reason: "withdrawn" });
    expect(await orderStatus(m.order)).toBe("picked_up");
    expect((await parcel(m.parcels[0]!)).recover_from).toBeNull();
    expect((await audits(d.id)).at(-1)).toEqual({
      actor_id: log.id,
      actor_role: "logistics",
      action: "driver.access.closed",
      details: {
        phone_removed: true,
        registration_canceled: false,
        vehicle_id: null,
        unreachable: true,
        reason: "Injoignable depuis hier",
        missions: 1,
        parcels: 0,
      },
    });
    expect(await count("gestion.staff_alerts where driver_id = $1", [d.id])).toBe(0);
    expect((await h.list(d)).statusCode).toBe(401);
  });

  it("DR19 R407: arrived at a pickup never finished: the order is confirmed again and logistics is told to ask the sender", async () => {
    const d = await h.driver();
    const m = await h.delivery(d.id, {
      orderStatus: "assigned",
      parcelStatus: "to_collect",
      missionStatus: "arrived",
    });
    await h.q("update core.missions set kind = 'pickup' where id = $1", [m.mission]);
    ok(await gone(d.id));
    expect(await mission(m.mission)).toEqual({ status: "finished", end_reason: "driverRemoved" });
    expect(await orderStatus(m.order)).toBe("confirmed");
    for (const p of m.parcels)
      expect(await parcel(p)).toMatchObject({ status: "to_collect", recover_from: null });
    // what was taken or paid there is known by nobody: no parcel is marked, somebody asks
    expect(
      await rows(
        "select kind, rule, recipient_role, entity, entity_id, details from gestion.staff_alerts where driver_id = $1",
        [d.id],
      ),
    ).toEqual([
      {
        kind: "pickupToCheck",
        rule: "R407",
        recipient_role: "logistics",
        entity: "order",
        entity_id: m.order,
        details: {},
      },
    ]);
  });

  it("DR19: a pickup accepted, not arrived: taken back with no alert", async () => {
    const d = await h.driver();
    const m = await h.delivery(d.id, {
      orderStatus: "assigned",
      parcelStatus: "to_collect",
      missionStatus: "accepted",
    });
    await h.q("update core.missions set kind = 'pickup' where id = $1", [m.mission]);
    ok(await gone(d.id));
    expect(await mission(m.mission)).toEqual({ status: "finished", end_reason: "driverRemoved" });
    expect(await orderStatus(m.order)).toBe("confirmed");
    expect(await count("gestion.staff_alerts where driver_id = $1", [d.id])).toBe(0);
  });

  it("DR19 R501: picked up parcels offered to them or to another driver: to recover, the offer is withdrawn", async () => {
    for (const offeredToThem of [true, false]) {
      const d = await h.driver();
      const other = await h.driver();
      const m = await h.delivery(offeredToThem ? d.id : other.id);
      await pickedBy(m.order, d.id);
      ok(await gone(d.id));
      expect(await mission(m.mission), String(offeredToThem)).toEqual({
        status: "finished",
        end_reason: "withdrawn",
      });
      for (const p of m.parcels)
        expect(await parcel(p)).toMatchObject({ status: "taken", recover_from: d.id });
      expect(await account(other.id)).toBe("active");
    }
  });

  it("DR19 R501 R702: a delivery under way, one parcel handed over with COD: the other one fails without a try, no SMS, and the cash is declared 0", async () => {
    const d = await h.driver();
    const m = await h.arrivedWithCodes(d, 2, { merchant: true, cods: [30000, 45000] });
    const codes = await h.codesOf(m.order);
    ok(await h.proof(d, m.parcels[0]!, h.proofBody(codes[0]!)));
    const sms = () => count("core.outbox where topic like 'sms%'");
    const before = await sms();

    ok(await gone(d.id));
    expect(await sms()).toBe(before);
    expect(await mission(m.mission)).toEqual({ status: "finished", end_reason: null });
    expect(await parcel(m.parcels[0]!)).toMatchObject({
      status: "handed_over",
      recover_from: null,
    });
    expect(await parcel(m.parcels[1]!)).toEqual({
      status: "delivery_failed",
      attempts: 0,
      recover_from: d.id,
    });
    expect(await orderStatus(m.order)).toBe("in_transit");
    expect(await count("core.mission_failures where parcel_id = $1", [m.parcels[1]])).toBe(0);
    expect(
      await h.one(
        `select actor_id, reason_code, reason_note from core.status_events
          where subject_id = $1 and to_status = 'delivery_failed'`,
        [m.parcels[1]],
      ),
    ).toEqual({ actor_id: log.id, reason_code: null, reason_note: null });
    // the delivery someone else ended is not a good one
    expect(
      await rows(
        "select ok from core.mission_outcomes($1, '2020-01-01', '2099-01-01') where mission_id = $2",
        [d.id, m.mission],
      ),
    ).toEqual([{ ok: false }]);

    const [s] = await rows(
      "select id, status, declared_millimes, declared_by from gestion.cash_sessions where driver_id = $1",
      [d.id],
    );
    expect(s).toMatchObject({ status: "declared", declared_millimes: "0", declared_by: log.id });
    expect((await audits(s!.id)).at(-1)).toMatchObject({
      actor_id: log.id,
      action: "cashDeclaredForDriver",
      details: { expected_millimes: 30000, driver_id: d.id },
    });
    expect(JSON.stringify((await audits(d.id)).at(-1)!.details)).not.toContain("millimes");

    // the existing flow: the cashier counts, a gap stays owed, the accountant, then Direction
    const cashier = await h.staff("cashier");
    const acc = await h.staff("accountant");
    const manager = await h.staff("management");
    const counted = ok(
      await call("POST", `/v1/cash-sessions/${s!.id}/count`, cashier, {
        counted_millimes: 0,
        reason: "Livreur disparu",
      }),
    );
    expect(counted).toMatchObject({
      status: "counted",
      gap_millimes: -30000,
      declared_by: { id: log.id, name: "Test" },
    });
    const settle = { decision: "unjustified", reason: "disparu", without_driver_answer: true };
    h.clock.now += 48 * HOUR - 1;
    expect((await call("POST", `/v1/cash-sessions/${s!.id}/resolve`, acc, settle)).statusCode).toBe(
      409,
    );
    h.clock.now += 1;
    const escalated = ok(await call("POST", `/v1/cash-sessions/${s!.id}/resolve`, acc, settle));
    expect(escalated).toMatchObject({ status: "escalated", gap_millimes: -30000 });
    const closed = ok(
      await call("POST", `/v1/cash-sessions/${s!.id}/resolve`, manager, {
        decision: "unjustified",
        reason: "dette maintenue",
      }),
    );
    expect(closed).toMatchObject({
      status: "closed",
      gap_millimes: -30000,
      counted_millimes: 0,
      resolution: { decision: "unjustified" },
    });
    const monday = (
      await h.one(
        "select to_char(date_trunc('week', counted_at at time zone 'Africa/Tunis'), 'YYYY-MM-DD') as d from gestion.cash_sessions where id = $1",
        [s!.id],
      )
    ).d as string;
    const week = ok(await call("GET", `/v1/weekly-controls/${monday}`, manager));
    expect(week.cash_gaps.find((g: Json) => g.session_id === s!.id)).toMatchObject({
      expected_millimes: 30000,
      counted_millimes: 0,
      gap_millimes: -30000,
    });
  });

  it("DR19: a failed parcel still held and a returning one are to recover; the returning one is only recovered", async () => {
    const d = await h.driver();
    const failed = await h.delivery(d.id, {
      n: 1,
      parcelStatus: "delivery_failed",
      orderStatus: "in_transit",
      missionStatus: "accepted",
    });
    await failedBy(failed, d.id);
    const back = await h.delivery(d.id, {
      n: 1,
      parcelStatus: "delivery_failed",
      orderStatus: "in_transit",
      missionStatus: "accepted",
    });
    await failedBy(back, d.id);
    await h.q("update core.parcels set status = 'returning' where id = $1", [back.parcels[0]]);
    await h.q(
      `insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, occurred_at, reason_note)
       values ($1, 'parcel', $2, 'delivery_failed', 'returning', now(), 'Refusé')`,
      [back.order, back.parcels[0]],
    );
    ok(await gone(d.id));
    expect((await parcel(failed.parcels[0]!)).recover_from).toBe(d.id);
    expect((await parcel(back.parcels[0]!)).recover_from).toBe(d.id);

    // R503: no automatic return of a parcel nobody has
    const due = async () =>
      (
        await h.one("select core.recipient_return_due($1, '2099-01-01') as due", [
          failed.parcels[0],
        ])
      ).due;
    expect(await due()).toBe(false);

    const tab = ok(await call("GET", "/v1/parcels?queue=to_recover&limit=100", ops));
    const mine = tab.items.filter((i: Json) =>
      [failed.parcels[0], back.parcels[0]].includes(i.parcel_id),
    );
    expect(mine.map((i: Json) => i.next_action)).toEqual(["recover", "recover"]);
    expect(tab.counts.to_recover).toBeGreaterThanOrEqual(2);
    for (const [queue, id] of [
      ["undelivered", failed.parcels[0]],
      ["returning", back.parcels[0]],
    ]) {
      const other = ok(await call("GET", `/v1/parcels?queue=${queue}&limit=100`, ops));
      expect(other.items.map((i: Json) => i.parcel_id)).not.toContain(id);
    }
    expect(ok(await call("GET", `/v1/parcels/${back.parcels[0]}`, ops))).toMatchObject({
      recover_from: { driver_id: d.id, name: "Karim Ben Salah" },
      next_action: "recover",
    });

    const p = failed.parcels[0]!;
    expect(
      refusal(await call("POST", `/v1/parcels/${p}/retry`, ops, { from: "delivery_failed" })),
    ).toEqual([409, "from:toRecover"]);
    expect(
      refusal(
        await call("POST", `/v1/parcels/${p}/return`, ops, {
          from: "delivery_failed",
          reason: "x",
        }),
      ),
    ).toEqual([409, "from:toRecover"]);

    const b = back.parcels[0]!;
    // not back with the sender while nobody has it: no return fee
    expect(
      refusal(
        await call("POST", `/v1/parcels/${b}/hand-back`, ops, { from: "returning", fault: "none" }),
      ),
    ).toEqual([409, "from:toRecover"]);

    // R503: the recipient plans no next delivery of a parcel nobody has
    const token = randomUUID();
    await h.q(
      "insert into core.recipient_links (order_id, token_hash, locale, expires_at) values ($1, $2, 'fr', now() + interval '1 day')",
      [failed.order, token],
    );
    const link = async () =>
      (await h.one("select core.recipient_link_extra($1, now()) as x", [token])).x as Json;
    const slot = () =>
      h.one(
        "select core.recipient_link_apply($1, now(), null, null, null, now() + interval '20 hours', now() + interval '22 hours') as n",
        [token],
      );
    expect((await link()).failed).toEqual([]);
    expect((await slot()).n).toBe(0);
    expect(await count("core.recipient_slot_choices where parcel_id = $1", [p])).toBe(0);

    expect(
      ok(await call("POST", `/v1/parcels/${b}/depot`, ops, { from: "returning" })),
    ).toMatchObject({ status: "returning" });
    expect(await parcel(b)).toMatchObject({ status: "returning", recover_from: null });
    // sent again after a lost answer: the same answer
    expect(
      ok(await call("POST", `/v1/parcels/${b}/depot`, ops, { from: "returning" })),
    ).toMatchObject({ status: "returning" });
    // RV-01: at the depot, so no longer with the driver, also once the access is open again
    expect(await rows("select core.parcels_held_by($1) as id", [d.id])).toEqual([]);
    expect((await audits(b)).at(-1)).toMatchObject({
      actor_id: ops.id,
      actor_role: "operations",
      action: "parcel.recovered",
      details: { driver_id: d.id, order_id: back.order },
    });

    ok(await call("POST", `/v1/parcels/${p}/depot`, ops, { from: "delivery_failed" }));
    expect(await parcel(p)).toEqual({ status: "at_depot", attempts: 0, recover_from: null });
    expect((await audits(p)).at(-1)).toMatchObject({
      action: "parcel.recovered",
      details: { driver_id: d.id, order_id: failed.order },
    });

    ok(await call("POST", `/v1/drivers/${d.id}/reopen`, log));
    ok(await call("POST", `/v1/drivers/${d.id}/close`, log));
    expect(await account(d.id)).toBe("closed");
    ok(await call("POST", `/v1/drivers/${d.id}/reopen`, log));
    ok(await gone(d.id));
    expect((await parcel(b)).recover_from).toBeNull();
    expect(await count("gestion.staff_alerts where driver_id = $1", [d.id])).toBe(1);
  });

  it("DR19 R501: recovered at the depot, then a second driver delivers it", async () => {
    const d = await h.driver();
    const m = await h.arrivedWithCodes(d, 1);
    ok(await gone(d.id));
    const p = m.parcels[0]!;
    ok(await call("POST", `/v1/parcels/${p}/depot`, ops, { from: "delivery_failed" }));
    const b = await ready();
    const made = ok(
      await call("POST", "/v1/dispatch/assignments", log, { order_id: m.order, driver_id: b.id }),
    );
    ok(await h.accept(b, made.mission_id));
    ok(await h.event(b, made.mission_id, { type: "arrived" }));
    const [code] = await h.codesOf(m.order);
    ok(await h.proof(b, p, h.proofBody(code!)));
    expect(await parcel(p)).toEqual({ status: "handed_over", attempts: 0, recover_from: null });
    expect(await orderStatus(m.order)).toBe("delivered");
  });

  it("DR19: two drivers hold parcels of one order: each closing marks only their own", async () => {
    const a = await h.driver();
    const b = await h.driver();
    const m = await h.delivery(a.id, {
      parcelStatus: "delivery_failed",
      orderStatus: "in_transit",
      missionStatus: "accepted",
    });
    await failedBy(m, a.id);
    const second = await seed.mission(m.order, b.id);
    await h.q("update core.missions set status = 'accepted', accepted_at = $2 where id = $1", [
      second,
      h.iso(),
    ]);
    await h.q("update core.parcels set status = 'in_transit' where id = $1", [m.parcels[1]]);
    ok(await gone(a.id));
    expect((await parcel(m.parcels[0]!)).recover_from).toBe(a.id);
    expect(await parcel(m.parcels[1]!)).toMatchObject({ status: "in_transit", recover_from: null });
    expect((await mission(second)).status).toBe("accepted");
    ok(await gone(b.id));
    expect((await parcel(m.parcels[0]!)).recover_from).toBe(a.id);
    expect(await parcel(m.parcels[1]!)).toMatchObject({
      status: "delivery_failed",
      recover_from: b.id,
    });
  });

  it("DR11: a parcel to recover is declared lost by two people only, and the mark ends with it", async () => {
    const d = await h.driver();
    const m = await h.arrivedWithCodes(d, 1);
    ok(await gone(d.id));
    const p = m.parcels[0]!;
    expect((await parcel(p)).status).toBe("delivery_failed");
    const declared = ok(
      await call("POST", `/v1/parcels/${p}/loss-declarations`, log, {
        from: "delivery_failed",
        reason: "introuvable",
      }),
    );
    const own = await call("POST", `/v1/loss-declarations/${declared.id}/validate`, log, {
      from: "delivery_failed",
    });
    expect(own.statusCode).toBe(403);
    expect((await parcel(p)).recover_from).toBe(d.id);
    ok(
      await call("POST", `/v1/loss-declarations/${declared.id}/validate`, ops, {
        from: "delivery_failed",
      }),
    );
    expect(await parcel(p)).toEqual({ status: "lost", attempts: 0, recover_from: null });
  });
});

describe("WA5 DR19: who, replay, refusals and races", () => {
  it("DR19: Agent and Operations are refused, a blank reason and an unknown field too, an unknown driver is 404", async () => {
    const d = await h.driver();
    for (const who of [await h.staff("agent"), ops])
      expect((await gone(d.id, who)).statusCode).toBe(403);
    for (const body of [{}, { reason: "   " }, { reason: "x", other: 1 }])
      expect((await gone(d.id, log, body)).statusCode, JSON.stringify(body)).toBe(400);
    expect((await gone(randomUUID())).statusCode).toBe(404);
    expect(await account(d.id)).toBe("active");
    ok(await gone(d.id, await h.staff("admin")));
    expect(await account(d.id)).toBe("closed");
  });

  it("DR19: a replay answers the same and writes nothing more", async () => {
    const d = await h.driver();
    const m = await h.arrivedWithCodes(d, 1);
    const first = ok(await gone(d.id));
    const lines = () => count("gestion.audit_events");
    const before = [await lines(), await count("gestion.staff_alerts")];
    h.clock.now += 1000;
    expect(ok(await gone(d.id, log, { reason: "encore" })).access_closed_at).toBe(
      first.access_closed_at,
    );
    expect([await lines(), await count("gestion.staff_alerts")]).toEqual(before);
    expect((await parcel(m.parcels[0]!)).recover_from).toBe(d.id);
  });

  it("DR19: an assignment in flight is not slipped past and nothing deadlocks: 409 workChanged, nothing written, then it works", async () => {
    const d = await h.driver();
    await readyDriver(h.q, d.id, { seen: new Date(h.clock.now) });
    const held = await h.delivery(d.id, { parcelStatus: "at_depot" });
    const free = await h.delivery(d.id, { parcelStatus: "at_depot" });
    await h.q("delete from core.missions where id = $1", [free.mission]);

    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let assigned!: () => void;
    const locked = new Promise<void>((r) => (assigned = r));
    const inFlight = db.withActor(
      { userId: log.id, accountId: log.id, role: "logistics" },
      async (tx) => {
        await tx.execute(
          sql`select core.assign_mission(${free.order}::uuid, ${d.id}::uuid, 'picked_up', 'app', null, ${new Date(h.clock.now).toISOString()}::timestamptz)`,
        );
        assigned();
        await gate;
      },
    );
    await locked;
    const r = await gone(d.id);
    release();
    await inFlight;
    expect(refusal(r)).toEqual([409, "driver:workChanged"]);
    expect(await account(d.id)).toBe("active");
    expect(await mission(held.mission)).toEqual({ status: "proposed", end_reason: null });

    ok(await gone(d.id));
    expect(
      await count(
        "core.missions where driver_id = $1 and status in ('proposed', 'accepted', 'arrived') and end_reason is null",
        [d.id],
      ),
    ).toBe(0);
  });

  it("DR27: the app cannot run the internal steps, and only logistics or admin run the closing", async () => {
    const d = await h.driver();
    for (const fn of [
      "core.release_driver_work($1, now())",
      "gestion.declare_unreachable_cash($1, now())",
      "gestion.close_unanswered_counts(now())",
      "core.parcels_held_by($1)",
    ])
      await expect(
        asApp(
          h.testDb,
          { user: log.id, role: "logistics" },
          `select ${fn}`,
          fn.includes("$1") ? [d.id] : [],
        ),
      ).rejects.toThrow(/permission denied/);
    await expect(
      asApp(
        h.testDb,
        { user: ops.id, role: "operations" },
        "select core.close_unreachable_driver($1, 'x', now())",
        [d.id],
      ),
    ).rejects.toThrow(/forbidden/);
  });
});

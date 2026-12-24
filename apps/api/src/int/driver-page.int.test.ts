import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { account, asApp, codeOf } from "./cash-seed.ts";
import { startDelivery, type Env } from "./driver-delivery-setup.ts";
import { readyDriver } from "./driver-ready.ts";

// Slice RB4 (BO-11, screen A13; DR19, DR27): the papers to renew on the drivers list, what a driver did over 30 days and the cash they
// hold. Fake names, Tunisian-format fake phones. The figures are worked out by hand in each test.

const DAY = 86_400_000;
const HOUR = 3_600_000;
const ROLES = [
  "individual",
  "merchant",
  "driver",
  "agent",
  "customer_service",
  "operations",
  "management",
  "logistics",
  "accountant",
  "cashier",
  "admin",
] as const;
const PERFORMANCE_ROLES = ["management", "operations", "logistics", "admin"];
const CASH_ROLES = ["management", "operations", "logistics", "accountant", "cashier"];

let h: Env;
type Who = { id: string; cookie: string };
const staff = new Map<string, Who>();
const as = (role: string): Who => staff.get(role)!;

beforeAll(async () => {
  h = await startDelivery();
  // a driver's web session is bound to an enrolled phone
  const self = await h.driver();
  staff.set("driver", await h.session(self.id, true, { deviceId: self.device, bearer: false }));
  for (const role of ROLES.filter((r) => r !== "driver")) {
    const id = await account(h.testDb, role);
    if (role === "merchant")
      await h.q(
        `with c as (insert into core.companies (legal_name) values ('Boutique Test') returning id)
         insert into core.company_members (company_id, account_id, role) select c.id, $1, 'admin' from c`,
        [id],
      );
    staff.set(role, await h.session(id, role !== "individual" && role !== "merchant"));
  }
}, 240_000);
afterAll(async () => {
  await h?.stop();
});

const get = async (who: Who | null, url: string) => {
  const r = await h.app.inject({
    method: "GET",
    url,
    remoteAddress: "10.26.0.1",
    headers: who ? { cookie: `session=${who.cookie}` } : {},
  });
  return { status: r.statusCode, body: r.json() as any }; // eslint-disable-line @typescript-eslint/no-explicit-any
};

/** Today in Africa/Tunis by the API's clock, plus `days`, as `YYYY-MM-DD`. */
const day = (days = 0) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Tunis" }).format(h.clock.now + days * DAY);
/** 00:00 in Tunis (UTC+1 all year) of the first day of the 30, as an instant in milliseconds. */
const windowStart = () => Date.parse(`${day(-29)}T00:00:00+01:00`);
const at = (ms: number) => new Date(ms).toISOString();

describe("BO-11 DR19: the two driver-page reads by role", () => {
  it("DR19: the performance is read by Direction, Opérations, Logistique and Admin; 403 for every other role; 401 without a session", async () => {
    const d = await h.driver();
    const url = `/v1/drivers/${d.id}/performance`;
    for (const role of ROLES)
      expect((await get(as(role), url)).status, role).toBe(
        PERFORMANCE_ROLES.includes(role) ? 200 : 403,
      );
    expect((await get(null, url)).status).toBe(401);
  });

  it("DR27: the cash is read by the five cash readers; 403 for every other role, Admin and the driver included; 401 without a session", async () => {
    const d = await h.driver();
    const url = `/v1/drivers/${d.id}/cash`;
    for (const role of ROLES)
      expect((await get(as(role), url)).status, role).toBe(CASH_ROLES.includes(role) ? 200 : 403);
    expect((await get(null, url)).status).toBe(401);
  });

  it("DR19 DR27: the database reads the STORED role, not the one the session claims", async () => {
    const d = await h.driver();
    const agent = { user: as("agent").id, role: "admin" };
    const calls = [
      "select core.driver_performance($1, now(), 30)",
      "select gestion.driver_cash($1, now(), 30)",
    ];
    for (const text of calls) {
      expect(await codeOf(asApp(h.testDb, agent, text, [d.id])), text).toBe("42501");
      expect(await codeOf(asApp(h.testDb, null, text, [d.id])), text).toBe("42501");
    }
    expect(
      await codeOf(asApp(h.testDb, agent, "select core.driver_renewals_total(30, now())", [])),
    ).toBe("42501");
  });

  it("BO-11: an account that is not a driver of the list is 404; a malformed id is 400", async () => {
    for (const path of ["performance", "cash"]) {
      for (const id of [randomUUID(), as("agent").id]) {
        const r = await get(as("logistics"), `/v1/drivers/${id}/${path}`);
        expect([r.status, r.body.error.code], `${path} ${id}`).toEqual([404, "NOT_FOUND"]);
      }
      expect((await get(as("logistics"), `/v1/drivers/nope/${path}`)).status, path).toBe(400);
    }
  });
});

describe("BO-11: the papers and the renewals of the drivers list", () => {
  type Item = {
    driver_id: string;
    papers: Record<string, string>;
    renewals: unknown[];
    licence_until: string | null;
  };
  const list = async (query: string) => {
    const r = await get(as("logistics"), `/v1/drivers${query}`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body as { items: Item[]; next_cursor: string | null; renewals_total: number };
  };
  const one = async (id: string) => (await get(as("logistics"), `/v1/drivers/${id}`)).body as Item;
  const papers = async (
    id: string,
    licence: string | null,
    ins: string | null,
    insp: string | null,
  ) => {
    await h.q(
      `insert into core.driver_profiles (driver_id, licence_until) values ($1, $2)
       on conflict (driver_id) do update set licence_until = $2`,
      [id, licence],
    );
    await h.q(
      `insert into core.vehicles (driver_id, insurance_until, inspection_until, created_at) values ($1, $2, $3, '2020-01-01')
       on conflict (driver_id) do update set insurance_until = $2, inspection_until = $3`,
      [id, ins, insp],
    );
  };

  it("BO-11: today, in 30 days, in 31 days, yesterday and no date: the state, the renewals in order and the total over every page", async () => {
    const before = (await list("?limit=1")).renewals_total;
    const a = await h.driver();
    const b = await h.driver();
    await papers(a.id, day(30), day(0), day(31));
    await papers(b.id, day(-1), null, day(-1));

    const first = await one(a.id);
    expect(first.papers).toEqual({ licence: "ok", insurance: "ok", inspection: "ok" });
    expect(first.renewals).toEqual([
      { paper: "insurance", until: day(0), days_left: 0 },
      { paper: "licence", until: day(30), days_left: 30 },
    ]);
    const second = await one(b.id);
    expect(second.papers).toEqual({
      licence: "expired",
      insurance: "missing",
      inspection: "expired",
    });
    // the same end: licence before inspection
    expect(second.renewals).toEqual([
      { paper: "licence", until: day(-1), days_left: -1 },
      { paper: "inspection", until: day(-1), days_left: -1 },
    ]);

    const page = await list("?limit=1");
    expect(page.items).toHaveLength(1);
    expect(page.next_cursor).not.toBeNull();
    expect(page.renewals_total).toBe(before + 4);
    const next = await list(`?limit=1&cursor=${page.next_cursor}`);
    expect(next.renewals_total).toBe(before + 4);
    const all = await list("?limit=100");
    expect(all.renewals_total).toBe(all.items.reduce((n, i) => n + i.renewals.length, 0));
  });

  it("BO-11 DR19: the licence is saved, read and emptied by PATCH; an ended licence never blocks an assignment (R302)", async () => {
    const d = await h.driver();
    await readyDriver(h.q, d.id, { seen: new Date(h.clock.now) });
    const patch = (who: Who, body: object) =>
      h.app.inject({
        method: "PATCH",
        url: `/v1/drivers/${d.id}/profile`,
        remoteAddress: "10.26.0.1",
        payload: body,
        headers: { cookie: `session=${who.cookie}`, origin: "https://gofast.example" },
      });
    const saved = await patch(as("logistics"), { licence_until: day(-1) });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json().licence_until).toBe(day(-1));
    // the other fields are not touched, nor the vehicle and its papers (GES-03)
    expect(saved.json().zones.length).toBeGreaterThan(0);
    expect(saved.json().vehicle).toMatchObject({ id: expect.any(String) });
    expect((await one(d.id)) as object).toMatchObject({
      insurance_until: "2099-12-31",
      vehicle: saved.json().vehicle,
    });
    expect((await get(as("management"), `/v1/drivers/${d.id}/profile`)).body.licence_until).toBe(
      day(-1),
    );
    expect((await one(d.id)).licence_until).toBe(day(-1));
    expect((await patch(as("operations"), { licence_until: null })).statusCode).toBe(403);

    const order = await h.delivery((await h.driver()).id);
    const reasons = async () =>
      (
        await h.one("select core.driver_block_reasons($1, $2, $3) as r", [
          d.id,
          order.order,
          at(h.clock.now),
        ])
      ).r as string[];
    expect(await reasons()).toEqual([]);

    const emptied = await patch(as("admin"), { licence_until: null });
    expect(emptied.json().licence_until).toBeNull();
    expect(await reasons()).toEqual([]);
    expect((await one(d.id)).papers.licence).toBe("missing");
  });
});

describe("BO-11: what a driver did over the last 30 days", () => {
  const picked = (order: string, ms: number) =>
    h.q(
      `insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, occurred_at)
       values ($1, 'order', $1, 'confirmed', 'picked_up', $2)`,
      [order, at(ms)],
    );
  const finish = (
    mission: string,
    o: { kind?: string; from?: number; to: number; endReason?: string | null },
  ) =>
    h.q(
      `update core.missions set kind = $2, status = 'finished', accepted_at = $3, finished_at = $4, end_reason = $5 where id = $1`,
      [mission, o.kind ?? "delivery", at(o.from ?? o.to - HOUR), at(o.to), o.endReason ?? null],
    );
  const handed = (order: string, parcel: string, driver: string, ms: number) =>
    h.q(
      `insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at)
       values ($1, 'parcel', $2, 'in_transit', 'handed_over', $3, $4)`,
      [order, parcel, driver, at(ms)],
    );
  const failed = async (
    m: { order: string; mission: string; parcels: string[] },
    driver: string,
    ms: number,
  ) =>
    h.q(
      `insert into core.mission_failures (order_id, mission_id, parcel_id, driver_id, client_event_id, reason_code, photo_id, occurred_at, received_at)
       values ($1, $2, $3, $4, $5, 'recipientAbsent', $6, $7, $7)`,
      [
        m.order,
        m.mission,
        m.parcels[0],
        driver,
        randomUUID(),
        await h.photo(driver, m.mission),
        at(ms),
      ],
    );
  const mission = async (order: string, driver: string) =>
    (
      await h.one(
        `insert into core.missions (order_id, driver_id, kind, status, offered_at) values ($1, $2, 'delivery', 'proposed', now()) returning id`,
        [order, driver],
      )
    ).id as string;
  const figures = async (driver: string) => {
    const r = await get(as("operations"), `/v1/drivers/${driver}/performance`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body as Record<string, unknown>;
  };

  it("BO-11: nothing done is zero counts over today and the 29 days before", async () => {
    const d = await h.driver();
    expect(await figures(d.id)).toEqual({
      driver_id: d.id,
      from: day(-29),
      to: day(0),
      missions: 0,
      succeeded: 0,
      deliveries_timed: 0,
      deliveries_on_time: 0,
    });
  });

  it("BO-11 T14: deliveries through the real proof and failure routes count, one handed over on time, a mixed one not a success", async () => {
    const d = await h.driver();
    const ok = await h.arrivedWithCodes(d, 1);
    // Picked up at the instant of the hand-over: an hour earlier can be the day before, and the promise ends at midnight (RV-08).
    await picked(ok.order, h.clock.now);
    await h.setCode(ok.parcels[0]!, "1234");
    const proved = await h.proof(d, ok.parcels[0]!, h.proofBody("1234"));
    expect(proved.json(), JSON.stringify(proved.json())).toMatchObject({
      mission_status: "finished",
    });
    expect(await figures(d.id)).toMatchObject({
      missions: 1,
      succeeded: 1,
      deliveries_timed: 1,
      deliveries_on_time: 1,
    });

    const mixed = await h.arrivedWithCodes(d, 2);
    await h.setCode(mixed.parcels[0]!, "1234");
    await h.proof(d, mixed.parcels[0]!, h.proofBody("1234"));
    const photo = await h.photo(d.id, mixed.mission);
    const refused = await h.event(d, mixed.mission, {
      type: "deliveryFailed",
      parcels: [
        {
          parcel_id: mixed.parcels[1],
          reason_code: "recipientAbsent",
          photo_id: photo,
          offline_failed_attempts: 0,
        },
      ],
    });
    expect(refused.statusCode, JSON.stringify(refused.json())).toBe(200);
    expect(await figures(d.id)).toMatchObject({
      missions: 2,
      succeeded: 1,
      deliveries_timed: 1,
      deliveries_on_time: 1,
    });
  });

  it("BO-11: late, exactly on time, no promise, closed by staff, removed, pickups, a second try, another driver and the 30-day edges", async () => {
    const d = await h.driver();
    const other = await h.driver();
    const now = h.clock.now;
    const make = () => h.delivery(d.id);

    // late: picked up 10 days ago (standard), handed over yesterday → 1 mission, success, timed, not on time
    const late = await make();
    await picked(late.order, now - 10 * DAY);
    await finish(late.mission, { to: now - DAY });
    await handed(late.order, late.parcels[0]!, d.id, now - DAY);
    // exactly at the promised time → success, timed, on time
    const exact = await make();
    await picked(exact.order, now - 8 * DAY);
    const promised = (
      await h.one("select core.promised_at('standard', $1, null) as at", [at(now - 8 * DAY)])
    ).at as Date;
    await finish(exact.mission, { to: promised.getTime() });
    await handed(exact.order, exact.parcels[0]!, d.id, promised.getTime());
    // no pickup event: no promised time → success, not timed
    const untimed = await make();
    await finish(untimed.mission, { to: now - DAY });
    await handed(untimed.order, untimed.parcels[0]!, d.id, now - DAY);
    // handed over on time 8 days ago, closed by staff yesterday → dated by the hand-over: success, timed, on time
    const closedLate = await make();
    await picked(closedLate.order, now - 8 * DAY);
    await finish(closedLate.mission, { from: now - 9 * DAY, to: now - DAY });
    await handed(closedLate.order, closedLate.parcels[0]!, d.id, promised.getTime());
    // the same, but handed over before the 30 days → not counted
    const old = await make();
    await finish(old.mission, { from: now - 41 * DAY, to: now - DAY });
    await handed(old.order, old.parcels[0]!, d.id, now - 40 * DAY);
    // one parcel handed over, one lost on the road, then closed by staff → a mission, not a success
    const lost = await make();
    await finish(lost.mission, { from: now - 3 * DAY, to: now - DAY });
    await handed(lost.order, lost.parcels[0]!, d.id, now - 2 * DAY);
    await h.q(
      `insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, reason_note)
       values ($1, 'parcel', gen_random_uuid(), 'in_transit', 'lost', $2, $3, 'Test')`,
      [lost.order, as("operations").id, at(now - DAY)],
    );
    // closed by staff: nothing handed over, nothing failed → not counted
    const closed = await make();
    await finish(closed.mission, { to: now - DAY });
    // taken away from the driver → not counted
    const removed = await make();
    await finish(removed.mission, { to: now - DAY, endReason: "driverRemoved" });
    await handed(removed.order, removed.parcels[0]!, d.id, now - DAY);
    // pickups: ok → success; failed → a mission; canceled with the order → not counted
    const pickup = await make();
    await finish(pickup.mission, { kind: "pickup", to: now - DAY });
    const pickupFailed = await make();
    await finish(pickupFailed.mission, {
      kind: "pickup",
      to: now - DAY,
      endReason: "pickupFailed",
    });
    const canceled = await make();
    await finish(canceled.mission, { kind: "pickup", to: now - DAY, endReason: "orderCanceled" });
    // another driver delivers the order whose pickup d made: theirs, not d's
    const theirs = await mission(pickup.order, other.id);
    await finish(theirs, { to: now - HOUR });
    await handed(pickup.order, pickup.parcels[0]!, other.id, now - HOUR);
    // two tries of one order by d: the first all failed, the second handed over → 2 missions, 1 success
    const again = await make();
    await finish(again.mission, { from: now - 5 * DAY, to: now - 5 * DAY + HOUR });
    await failed(again, d.id, now - 5 * DAY + HOUR);
    const retry = await mission(again.order, d.id);
    await finish(retry, { from: now - 4 * DAY, to: now - 4 * DAY + HOUR });
    await handed(again.order, again.parcels[0]!, d.id, now - 4 * DAY + HOUR);
    // the edges: 00:00 Tunis of the first day counts, a millisecond before does not, after now does not
    for (const to of [windowStart(), windowStart() - 1, now + 1000]) {
      const edge = await make();
      await finish(edge.mission, { kind: "pickup", to });
    }

    // late, exact, untimed, closedLate, lost, pickup, pickupFailed, try 1, try 2, edge = 10; successes: all but lost, pickupFailed, try 1 = 7
    expect(await figures(d.id)).toMatchObject({
      from: day(-29),
      to: day(0),
      missions: 10,
      succeeded: 7,
      deliveries_timed: 3,
      deliveries_on_time: 2,
    });
    expect(await figures(other.id)).toMatchObject({ missions: 1, succeeded: 1 });
  });
});

describe("BO-11 DR27: the cash a driver holds", () => {
  type Segment = "b2b" | "b2c";
  const session = async (
    driver: string,
    o: {
      status: "open" | "declared" | "counted";
      entries?: { segment: Segment; amount: number; at: number }[];
      gap?: number;
      countedAt?: number;
    },
  ) => {
    const openedAt = at(o.entries?.[0]?.at ?? o.countedAt ?? h.clock.now);
    const id = (
      await h.one(
        `insert into gestion.cash_sessions (driver_id, status, opened_at) values ($1, 'open', $2) returning id`,
        [driver, openedAt],
      )
    ).id as string;
    for (const e of o.entries ?? []) {
      const m = await h.delivery(driver, { merchant: e.segment === "b2b" });
      await h.q(
        `insert into gestion.cash_entries (session_id, driver_id, mission_id, order_id, segment, kind, expected_millimes,
                                           collected_millimes, collected_at) values ($1, $2, $3, $4, $5, 'freight', $6, $6, $7)`,
        [id, driver, m.mission, m.order, e.segment, e.amount, at(e.at)],
      );
    }
    if (o.status === "declared")
      await h.q(
        `update gestion.cash_sessions set status = 'declared', declared_millimes = 1000, declared_at = $2 where id = $1`,
        [id, at(h.clock.now)],
      );
    if (o.status === "counted")
      await h.q(
        `update gestion.cash_sessions set status = 'counted', declared_millimes = 50000, declared_at = $2, counted_millimes = 50000 + $3::bigint,
                expected_at_count_millimes = 50000, counted_at = $2, counted_by = $4, count_reason = 'Test' where id = $1`,
        [id, at(o.countedAt!), o.gap ?? 0, as("cashier").id],
      );
  };
  const cash = async (driver: string) => {
    const r = await get(as("accountant"), `/v1/drivers/${driver}/cash`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body;
  };
  const ceilings = async () =>
    (await h.one(
      "select cash_ceiling_b2b_millimes::int as b2b, cash_ceiling_b2c_millimes::int as b2c from core.pricing_settings",
    )) as { b2b: number; b2c: number };
  const NO_GAP = { sessions: 0, missing_millimes: 0, extra_millimes: 0 };

  it("BO-11 DR27: nothing held: both ceilings at zero, no due time, not late", async () => {
    const d = await h.driver();
    const c = await ceilings();
    expect(await cash(d.id)).toEqual({
      driver_id: d.id,
      ceilings: {
        b2b: { held_millimes: 0, ceiling_millimes: c.b2b, state: "ok" },
        b2c: { held_millimes: 0, ceiling_millimes: c.b2c, state: "ok" },
      },
      committed: { b2b_millimes: 0, b2c_millimes: 0 },
      handover_due_at: null,
      late: false,
      gaps: NO_GAP,
    });
  });

  it("BO-11 DR27 R304 D8: the cash of the missions already given is shown per segment, as the dispatch counts it", async () => {
    const d = await h.driver();
    const other = await h.driver();
    const give = async (driver: string, merchant: boolean, millimes: number, status: string) => {
      const m = await h.delivery(driver, { merchant });
      await h.q(
        `update core.orders set payment_mode = 'cashDelivery', total_millimes = $2 where id = $1`,
        [m.order, millimes],
      );
      await h.q(`update core.missions set status = $2, accepted_at = $3 where id = $1`, [
        m.mission,
        status,
        at(h.clock.now),
      ]);
    };
    await give(d.id, false, 9000, "accepted");
    await give(d.id, false, 4000, "arrived");
    await give(d.id, true, 7000, "accepted");
    await give(d.id, false, 5000, "expired");
    await give(other.id, false, 3000, "accepted");
    const body = await cash(d.id);
    expect(body.committed).toEqual({ b2b_millimes: 7000, b2c_millimes: 13000 });
    expect(body.ceilings.b2c.held_millimes).toBe(0);
  });

  it("BO-11 DR27 T27: held against each ceiling in an open session; due the next day at 18:00 Tunis, not late yet", async () => {
    const d = await h.driver();
    const c = await ceilings();
    await session(d.id, {
      status: "open",
      entries: [
        { segment: "b2b", amount: 7000, at: h.clock.now },
        { segment: "b2c", amount: c.b2c, at: h.clock.now },
      ],
    });
    expect(await cash(d.id)).toMatchObject({
      ceilings: {
        b2b: { held_millimes: 7000, ceiling_millimes: c.b2b, state: "ok" },
        b2c: { held_millimes: c.b2c, ceiling_millimes: c.b2c, state: "reached" },
      },
      handover_due_at: at(Date.parse(`${day(1)}T18:00:00+01:00`)),
      late: false,
    });
  });

  it("BO-11 DR27 R304: a declared session not counted is still held; from the oldest collection, past the due time, late", async () => {
    const d = await h.driver();
    await session(d.id, {
      status: "declared",
      entries: [{ segment: "b2c", amount: 4000, at: h.clock.now - 3 * DAY }],
    });
    await session(d.id, {
      status: "open",
      entries: [{ segment: "b2c", amount: 1000, at: h.clock.now }],
    });
    const r = await cash(d.id);
    expect(r.ceilings.b2c.held_millimes).toBe(5000);
    expect(r.handover_due_at).toBe(at(Date.parse(`${day(-2)}T18:00:00+01:00`)));
    expect(r.late).toBe(true);
    expect(r.gaps).toEqual(NO_GAP);
  });

  it("BO-11 DR27 R703: a missing and an extra gap are not netted; no gap and a count before the 30 days are left out", async () => {
    const d = await h.driver();
    await session(d.id, { status: "counted", gap: -2000, countedAt: h.clock.now - DAY });
    await session(d.id, { status: "counted", gap: 3000, countedAt: windowStart() });
    await session(d.id, { status: "counted", gap: 0, countedAt: h.clock.now - DAY });
    await session(d.id, { status: "counted", gap: -9000, countedAt: windowStart() - 1 });
    const r = await cash(d.id);
    expect(r.gaps).toEqual({ sessions: 2, missing_millimes: 2000, extra_millimes: 3000 });
    // a counted session is no longer held
    expect(r.ceilings.b2c.held_millimes).toBe(0);
    expect(r.handover_due_at).toBeNull();
  });
});

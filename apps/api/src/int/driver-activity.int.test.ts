import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { account, asApp, codeOf } from "./cash-seed.ts";
import { startDelivery, type Env } from "./driver-delivery-setup.ts";
import { readyDriver } from "./driver-ready.ts";
import { missionSeed } from "./mission-seed.ts";

// Slice XC5 (LIV-11, screens AL18, AL19 and A13): the driver's history and planning, and the weekly hours staff write. Fake names,
// Tunisian-format fake phones. The figures are worked out by hand in each test.

const DAY = 86_400_000;
const HOUR = 3_600_000;
const STAFF = [
  "agent",
  "customer_service",
  "operations",
  "management",
  "logistics",
  "accountant",
  "cashier",
  "admin",
] as const;
const READERS = ["management", "operations", "logistics", "admin"];

let h: Env;
type Who = { id: string; cookie: string };
/* eslint-disable @typescript-eslint/no-explicit-any */
const staff = new Map<string, Who>();
const as = (role: string): Who => staff.get(role)!;

beforeAll(async () => {
  h = await startDelivery();
  for (const role of STAFF) staff.set(role, await h.session(await account(h.testDb, role), true));
}, 240_000);
afterAll(async () => {
  await h?.stop();
});

const call = async (who: Who | null, method: "GET" | "PUT", url: string, payload?: object) => {
  const r = await h.app.inject({
    method,
    url,
    remoteAddress: "10.27.0.1",
    ...(payload ? { payload } : {}),
    headers: {
      ...(who ? { cookie: `session=${who.cookie}` } : {}),
      ...(method === "PUT" ? { origin: "https://gofast.example" } : {}),
    },
  });
  return { status: r.statusCode, body: r.json() as any };
};
const field = (r: { body: any }) => r.body.error.fields[0];

/** A driver with a web session bound to their phone; the account is old enough to have 12 months of history. */
async function driver(): Promise<Who & { device: string }> {
  const d = await h.driver();
  await h.q("update core.accounts set created_at = now() - interval '3 years' where id = $1", [
    d.id,
  ]);
  const s = await h.session(d.id, true, { deviceId: d.device, bearer: false });
  return { id: d.id, cookie: s.cookie, device: d.device };
}

const tunis = (ms: number) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Tunis" }).format(ms);
const today = (days = 0) => tunis(h.clock.now + days * DAY);
const midnight = (day: string) => Date.parse(`${day}T00:00:00+01:00`);
/** The month `back` months before the current one. */
const month = (back = 0) => {
  const [y, m] = today().split("-").map(Number) as [number, number];
  return new Date(Date.UTC(y, m - 1 - back, 1)).toISOString().slice(0, 7);
};
/** Monday = 1. */
const weekday = (day: string) => new Date(`${day}T00:00:00Z`).getUTCDay() || 7;

describe("LIV-11 AL18: the history of the signed-in driver", () => {
  const { picked, finish, handed } = missionSeed(() => h);
  const history = async (who: Who, m?: string) => {
    const r = await call(who, "GET", `/v1/driver/history${m ? `?month=${m}` : ""}`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body;
  };
  /** A pickup finished at `ms`. */
  const pickup = async (d: Who, ms: number, ok = true) => {
    const o = await h.delivery(d.id);
    await finish(o.mission, {
      kind: "pickup",
      from: ms - HOUR,
      to: ms,
      endReason: ok ? null : "pickupFailed",
    });
    // A real order always has its two zones (the quote gives them).
    await h.q(
      "update core.orders set departure_zone_id = z.id, arrival_zone_id = z.id from (select id from core.zones order by id limit 1) z where core.orders.id = $1",
      [o.order],
    );
    return o;
  };

  it("LIV-11: nothing done is zero counts, no day, and the months from the account's first to the current one, 12 at most", async () => {
    const d = await driver();
    const monday = tunis(midnight(today()) - (weekday(today()) - 1) * DAY + 12 * HOUR);
    expect(await history(d)).toEqual({
      month: month(),
      first_month: month(11),
      last_month: month(),
      week: { from: monday, to: today(), missions: 0, succeeded: 0 },
      missions: 0,
      succeeded: 0,
      deliveries_timed: 0,
      deliveries_on_time: 0,
      ratings: 0,
      stars_total: 0,
      days: [],
    });
    await h.q("update core.accounts set created_at = $2 where id = $1", [
      d.id,
      new Date(midnight(`${month(2)}-01`)),
    ]);
    expect((await history(d)).first_month).toBe(month(2));
    expect((await call(d, "GET", `/v1/driver/history?month=${month(2)}`)).status).toBe(200);
    for (const m of [month(3), month(-1)]) {
      const r = await call(d, "GET", `/v1/driver/history?month=${m}`);
      expect([r.status, field(r)], m).toEqual([400, { name: "month", reason: "outOfRange" }]);
    }
    expect((await call(d, "GET", "/v1/driver/history?month=2026-13")).status).toBe(400);
  });

  it("LIV-11: a month holds its missions from 00:00 to 24:00 in Tunis, day by day, newest first; another driver's are not there", async () => {
    const d = await driver();
    const other = await driver();
    const start = midnight(`${month()}-01`); // of this month
    const last = tunis(start - HOUR); // the last day of the month before
    await pickup(d, start - 1000);
    await pickup(d, start - 2 * HOUR, false);
    await pickup(d, start - 3 * DAY);
    await pickup(d, start);
    await pickup(other, start - 1000);

    const before = await history(d, month(1));
    expect(before).toMatchObject({ month: month(1), week: null, missions: 3, succeeded: 2 });
    expect(before.days).toEqual([
      { day: last, missions: 2, succeeded: 1 },
      { day: tunis(start - 3 * DAY), missions: 1, succeeded: 1 },
    ]);
    const now = await history(d);
    expect(now).toMatchObject({ month: month(), missions: 1, succeeded: 1 });
    expect(now.days).toEqual([{ day: `${month()}-01`, missions: 1, succeeded: 1 }]);
  });

  it("LIV-11: the week runs from Monday 00:00 in Tunis to now, also over the start of a month", async () => {
    const d = await driver();
    const monday = midnight(today()) - (weekday(today()) - 1) * DAY;
    await pickup(d, monday - 1000);
    await pickup(d, monday);
    await pickup(d, h.clock.now - 1000 < monday ? monday : h.clock.now - 1000, false);
    expect((await history(d)).week).toMatchObject({ missions: 2, succeeded: 1 });
  });

  it("LIV-11 BO-11: a delivery is dated by its hand-over, not by a late closing, and the ratings are a sum only", async () => {
    const d = await driver();
    const o = await h.delivery(d.id);
    const done = midnight(`${month(1)}-15`) + 12 * HOUR;
    await picked(o.order, done - 10 * DAY); // standard: late
    await finish(o.mission, { from: done - DAY, to: h.clock.now - 1000 }); // closed by staff much later
    await handed(o.order, o.parcels[0]!, d.id, done);
    await h.q(
      `insert into core.delivery_ratings (order_id, driver_id, rated_by, stars, comment, rated_at) values ($1, $2, 'recipient', 4, '', $3)`,
      [o.order, d.id, new Date(done + HOUR)],
    );
    const r = await history(d, month(1));
    expect(r).toMatchObject({
      missions: 1,
      succeeded: 1,
      deliveries_timed: 1,
      deliveries_on_time: 0,
      ratings: 1,
      stars_total: 4,
      days: [{ day: `${month(1)}-15`, missions: 1, succeeded: 1 }],
    });
    // the current month: neither the late closing nor the rating
    expect(await history(d)).toMatchObject({ missions: 0, ratings: 0 });
  });

  it("LIV-11 EX14: the day lists the driver's own missions without a name, phone or street, newest first; a day out of range is a 400", async () => {
    const d = await driver();
    const other = await driver();
    const noon = midnight(`${month(1)}-10`) + 12 * HOUR;
    const a = await pickup(d, noon);
    const b = await pickup(d, noon + HOUR, false);
    await pickup(other, noon);
    const r = await call(d, "GET", `/v1/driver/history/${month(1)}-10`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.day).toBe(`${month(1)}-10`);
    expect(r.body.items.map((i: any) => [i.mission_id, i.kind, i.done_at, i.succeeded])).toEqual([
      [b.mission, "pickup", new Date(noon + HOUR).toISOString(), false],
      [a.mission, "pickup", new Date(noon).toISOString(), true],
    ]);
    for (const i of r.body.items) {
      expect(Object.keys(i).sort()).toEqual([
        "done_at",
        "kind",
        "mission_id",
        "succeeded",
        "tracking_number",
        "zone",
      ]);
      expect(i.zone).toMatchObject({ name: expect.any(String), name_ar: expect.any(String) });
    }
    expect((await call(d, "GET", `/v1/driver/history/${month(1)}-11`)).body.items).toEqual([]);
    for (const day of [today(1), `${month(12)}-28`]) {
      const no = await call(d, "GET", `/v1/driver/history/${day}`);
      expect([no.status, field(no)], day).toEqual([400, { name: "day", reason: "outOfRange" }]);
    }
    expect((await call(d, "GET", "/v1/driver/history/2026-02-30")).status).toBe(400);
  });

  it("LIV-11: a day runs from 00:00 to 23:59:59 in Tunis; a pickup shows its departure zone and a delivery its arrival zone", async () => {
    const d = await driver();
    const day = `${month(1)}-12`;
    const start = midnight(day);
    const zones = (await h.q("select id from core.zones order by id limit 2")).rows.map(
      (z: any) => z.id,
    ) as [string, string];
    expect(zones).toHaveLength(2);
    const twoZones = (order: string) =>
      h.q("update core.orders set departure_zone_id = $2, arrival_zone_id = $3 where id = $1", [
        order,
        ...zones,
      ]);
    await pickup(d, start - 1000);
    await pickup(d, start + DAY);
    const first = await pickup(d, start);
    const last = await h.delivery(d.id);
    const done = start + DAY - 1000;
    await picked(last.order, done - HOUR);
    await finish(last.mission, { to: done });
    await handed(last.order, last.parcels[0]!, d.id, done);
    await twoZones(first.order);
    await twoZones(last.order);
    const { items } = (await call(d, "GET", `/v1/driver/history/${day}`)).body;
    expect(items.map((i: any) => [i.mission_id, i.kind, i.zone.id])).toEqual([
      [last.mission, "delivery", zones[1]],
      [first.mission, "pickup", zones[0]],
    ]);
  });
});

describe("LIV-11 AL19 A13: the planning", () => {
  const hours = (d: string, shifts: object[], who = as("logistics")) =>
    call(who, "PUT", `/v1/drivers/${d}/weekly-hours`, { shifts });
  const own = async (who: Who) =>
    (await call(who, "GET", "/v1/driver/planning")).body.days as any[];
  const alerts = async (id: string) =>
    (
      await h.q(
        `select recipient_role, rule, details -> 'days' as days, handled_at is not null as handled
           from gestion.staff_alerts where kind = 'driverUnavailable' and driver_id = $1 order by created_at, id`,
        [id],
      )
    ).rows;
  const say = (who: Who, days: string[]) =>
    call(who, "PUT", "/v1/driver/unavailable-days", { days });

  it("LIV-11: 14 days from today; no hours is unplanned, then the weekly hours repeat and the other weekdays are off", async () => {
    const d = await driver();
    await readyDriver(h.q, d.id, { seen: new Date(h.clock.now) });
    const empty = await own(d);
    expect(empty.map((x) => x.day)).toEqual(Array.from({ length: 14 }, (_, n) => today(n)));
    expect(empty[0]).toEqual({
      day: today(),
      state: "unplanned",
      shift: null,
      unavailable: false,
      rounds: [],
    });
    const zone = (await h.one(
      "select z.id, z.name from core.driver_zones d join core.zones z on z.id = d.zone_id where d.driver_id = $1 limit 1",
      [d.id],
    )) as { id: string; name: string };
    const wd = weekday(today(1));
    const shifts = [{ weekday: wd, start_time: "09:00", end_time: "17:30", zone_ids: [zone.id] }];
    const saved = await hours(d.id, shifts);
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body).toMatchObject({ driver_id: d.id, shifts });
    const days = await own(d);
    for (const [n, x] of days.entries())
      expect([x.state, x.shift?.start_time ?? null], x.day).toEqual(
        n % 7 === 1 ? ["working", "09:00"] : ["off", null],
      );
    expect(days[1].shift).toMatchObject({ end_time: "17:30", zones: [{ name: zone.name }] });

    // R302: a zone taken off the profile leaves the hours; the hours stay
    await h.q("delete from core.driver_zones where driver_id = $1 and zone_id = $2", [
      d.id,
      zone.id,
    ]);
    expect((await own(d))[1].shift).toEqual({ start_time: "09:00", end_time: "17:30", zones: [] });
    // the whole week is replaced
    expect((await hours(d.id, [])).body.shifts).toEqual([]);
    expect((await own(d))[1].state).toBe("unplanned");
  });

  it("LIV-11 DR19: four roles read the planning, two write the hours; 404 for no driver; the stored role decides", async () => {
    const d = await driver();
    for (const role of STAFF) {
      expect((await call(as(role), "GET", `/v1/drivers/${d.id}/planning`)).status, role).toBe(
        READERS.includes(role) ? 200 : 403,
      );
      expect((await hours(d.id, [], as(role))).status, role).toBe(
        ["logistics", "admin"].includes(role) ? 200 : 403,
      );
    }
    expect((await call(d, "GET", `/v1/drivers/${d.id}/planning`)).status).toBe(403);
    for (const id of [randomUUID(), as("agent").id]) {
      expect((await call(as("admin"), "GET", `/v1/drivers/${id}/planning`)).status).toBe(404);
      expect((await hours(id, [])).status).toBe(404);
    }
    const liar = { user: as("agent").id, role: "logistics" };
    for (const [text, values] of [
      ["select core.driver_planning($1, now(), 14)", [d.id]],
      ["select core.set_driver_shifts($1, '[]', now())", [d.id]],
      ["select core.own_planning(now(), 14)", []],
      ["select core.driver_history(null, now())", []],
      ["select core.driver_history_day(current_date, now())", []],
      ["select core.set_unavailable_days('{}', now(), 14)", []],
    ] as [string, unknown[]][]) {
      expect(await codeOf(asApp(h.testDb, liar, text, values)), text).toBe("42501");
      expect(await codeOf(asApp(h.testDb, null, text, values)), text).toBe("42501");
    }
  });

  it("LIV-11: refused hours write nothing: a weekday twice, an end not after the start, a zone that is not the driver's", async () => {
    const d = await driver();
    await readyDriver(h.q, d.id, { seen: new Date(h.clock.now) });
    const ok = { weekday: 2, start_time: "08:00", end_time: "12:00", zone_ids: [] };
    await hours(d.id, [ok]);
    const stranger = (
      await h
        .one(
          "select id from core.zones z where not exists (select 1 from core.driver_zones d where d.driver_id = $1 and d.zone_id = z.id) limit 1",
          [d.id],
        )
        .catch(() => null)
    )?.id as string | undefined;
    const cases: [object[], number, object][] = [
      [[ok, ok], 400, { name: "shifts.1.weekday", reason: "duplicate" }],
      [[{ ...ok, end_time: "08:00" }], 400, { name: "shifts.0.end_time", reason: "invalid" }],
      [
        [
          { ...ok, weekday: 1 },
          { ...ok, zone_ids: [stranger ?? randomUUID()] },
        ],
        422,
        { name: "shifts.1.zone_ids", reason: "notADriverZone" },
      ],
    ];
    for (const [shifts, status, f] of cases) {
      const r = await hours(d.id, shifts);
      expect([r.status, field(r)]).toEqual([status, f]);
    }
    const now = await call(as("admin"), "GET", `/v1/drivers/${d.id}/planning`);
    expect(now.body.shifts).toEqual([ok]);
    // the audit log: one entry for the write, none for the refusals nor for the same week sent again
    await hours(d.id, [ok]);
    const log = await h.q(
      "select details from gestion.audit_events where action = 'driver.hours.updated' and entity_id = $1",
      [d.id],
    );
    expect(log.rows).toEqual([{ details: { before: [], after: [ok] } }]);
  });

  it("LIV-11 R302: days said unavailable show on both sides and raise one alert for Logistique; taken back, the alert closes", async () => {
    const d = await driver();
    const other = await driver();
    await say(other, [today(1)]);
    const r = await say(d, [today(5), today(1)]);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const off = (days: any[]) => days.filter((x) => x.unavailable).map((x) => [x.day, x.state]);
    const both = [
      [today(1), "unavailable"],
      [today(5), "unavailable"],
    ];
    expect(off(r.body.days)).toEqual(both);
    expect(
      off((await call(as("operations"), "GET", `/v1/drivers/${d.id}/planning`)).body.days),
    ).toEqual(both);
    const one = { recipient_role: "logistics", rule: "R302", days: [today(1), today(5)] };
    expect(await alerts(d.id)).toEqual([{ ...one, handled: false }]);
    // the same list again, and one day less: no new alert, the first stays open for the day left
    h.clock.now += 1000;
    await say(d, [today(1), today(5)]);
    await say(d, [today(5)]);
    expect(await alerts(d.id)).toEqual([{ ...one, handled: false }]);
    // another day: a second alert
    h.clock.now += 1000;
    await say(d, [today(5), today(6)]);
    expect(await alerts(d.id)).toHaveLength(2);
    await say(d, []);
    expect((await alerts(d.id)).map((a: any) => a.handled)).toEqual([true, true]);
    expect((await alerts(other.id)).map((a: any) => a.handled)).toEqual([false]);
    expect(off(await own(other))).toEqual([[today(1), "unavailable"]]);
  });

  it("LIV-11: today and the 14th day are accepted; yesterday, the 15th and a day no calendar has are refused with nothing written", async () => {
    const d = await driver();
    expect((await say(d, [today(), today(13)])).status).toBe(200);
    for (const bad of [today(-1), today(14)]) {
      const r = await say(d, [today(2), bad]);
      expect([r.status, field(r)]).toEqual([422, { name: "days.1", reason: "outOfRange" }]);
    }
    expect((await say(d, ["2026-02-30"])).status).toBe(400);
    expect((await own(d)).filter((x) => x.unavailable).map((x) => x.day)).toEqual([
      today(),
      today(13),
    ]);
  });

  it("LIV-11 BO-15: a round given to the driver shows on its Tunis day; a canceled one and another driver's do not", async () => {
    const d = await driver();
    const other = await driver();
    const start = midnight(today(1)); // 00:00 in Tunis is still the day before in UTC
    const add = (who: string, name: string, canceled: Date | null) =>
      h.q(
        `insert into core.rounds (name, start_at, driver_id, created_by, created_at, canceled_at) values ($1, $2, $3, $4, now(), $5)`,
        [name, new Date(start), who, as("logistics").id, canceled],
      );
    await add(d.id, "Tournée Centre", null);
    await add(d.id, "Annulée", new Date());
    await add(other.id, "Autre", null);
    const days = await own(d);
    expect(days.map((x) => x.rounds.length)).toEqual([0, 1, ...Array(12).fill(0)]);
    expect(days[1].rounds[0]).toMatchObject({
      name: "Tournée Centre",
      start_at: new Date(start).toISOString(),
      stop_count: 0,
    });
  });

  it("LIV-11 BO-15: a round counts the stops still to do or done, not the ones that are gone", async () => {
    const d = await driver();
    const round = (
      await h.one(
        "insert into core.rounds (name, start_at, driver_id, created_by, created_at) values ('Tournée', $1, $2, $3, now()) returning id",
        [new Date(midnight(today(1)) + 9 * HOUR), d.id, as("logistics").id],
      )
    ).id as string;
    // Two pickups done by the round, and one order whose pickup is no longer to do: its stop is gone.
    const orders = [await h.delivery(d.id)];
    const finished = (mission: string) =>
      h.q(
        "update core.missions set kind = 'pickup', status = 'finished', finished_at = $2 where id = $1",
        [mission, new Date(h.clock.now)],
      );
    for (let n = 0; n < 2; n += 1) {
      await finished(orders.at(-1)!.mission);
      orders.push(await h.delivery(d.id));
    }
    await finished(orders[2]!.mission);
    for (const [n, o] of orders.entries())
      await h.q(
        "insert into core.round_stops (round_id, order_id, leg, position, mission_id) values ($1, $2, 'pickup', $3, $4)",
        [round, o.order, n + 1, n < 2 ? o.mission : null],
      );
    expect((await own(d))[1].rounds[0].stop_count).toBe(2);
  });

  it("LIV-11 GES-06 DR36: an approved leave comes first for its driver, a waiting or refused one does not, and staff never see it", async () => {
    const d = await driver();
    const file = (
      await h.one(
        "insert into gestion.staff_files (full_name, account_id, job, status, hired_on, created_at) values ('Livreur Test', $1, 'driver', 'employee', '2020-01-01', now()) returning id",
        [d.id],
      )
    ).id as string;
    const leave = (from: string, to: string, status: string) =>
      h.q(
        `insert into gestion.staff_leaves (staff_file_id, kind, first_day, last_day, note, status, created_at, created_by, decided_at, decided_by)
         values ($1, 'sick', $2, $3, 'Note privée', $4, now(), $5, case when $4 <> 'requested' then now() end, case when $4 <> 'requested' then $5::uuid end)`,
        [file, from, to, status, as("admin").id],
      );
    await leave(today(-3), today(1), "approved");
    await leave(today(12), today(20), "approved");
    await leave(today(4), today(4), "requested");
    await leave(today(5), today(5), "refused");
    await say(d, [today(1), today(2)]);
    const states = (days: any[]) => days.map((x) => x.state);
    const none = Array(9).fill("unplanned");
    const mine = await own(d);
    expect(states(mine)).toEqual(["leave", "leave", "unavailable", ...none, "leave", "leave"]);
    expect(mine[1].unavailable).toBe(true);
    expect(JSON.stringify(mine)).not.toMatch(/sick|priv/);
    const seen = await call(as("admin"), "GET", `/v1/drivers/${d.id}/planning`);
    expect(states(seen.body.days)).toEqual([
      "unplanned",
      "unavailable",
      "unavailable",
      ...none,
      "unplanned",
      "unplanned",
    ]);
    expect(states(await own(await driver()))).not.toContain("leave");
    for (const role of READERS) {
      const read = await call(as(role), "GET", `/v1/drivers/${d.id}/planning`);
      expect(states(read.body.days), role).not.toContain("leave");
    }
  });

  it("LIV-11 DR36: the two definers of `gestion` check no role, so no login may call them, only the definers that need them", async () => {
    const { rows } = await h.q(
      `select p.proname as fn, r.rolname as role
         from pg_proc p cross join pg_roles r
        where p.pronamespace = 'gestion'::regnamespace and p.proname in ('driver_leave_days', 'driver_unavailable_alert')
          and r.rolname like 'fastgo%' and r.rolname not in ('fastgo_migrator') and p.proowner <> r.oid
          and has_function_privilege(r.oid, p.oid, 'execute')
        order by 1, 2`,
    );
    expect(rows).toEqual([
      { fn: "driver_leave_days", role: "fastgo_order_writer" },
      // 0184 (ZB3): the end of an access settles the alerts of the days off.
      { fn: "driver_unavailable_alert", role: "fastgo_driver_writer" },
      { fn: "driver_unavailable_alert", role: "fastgo_order_writer" },
    ]);
  });
});

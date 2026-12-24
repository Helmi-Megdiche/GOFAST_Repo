import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FAILURE_REASONS, PARCEL_NEXT, type ParcelStatus } from "@fastgo/domain";
import { parse } from "yaml";
import { bundledSpecPath } from "../http/spec.ts";
import { account, asApp, codeOf } from "./cash-seed.ts";
import { startDelivery, type Env } from "./driver-delivery-setup.ts";
import { at, missionSeed } from "./mission-seed.ts";

// XB12 (BO-17, DR32, T31): the success and failures report over HTTP and at the database level, and its agreement with the drivers and the
// delays reports. The clock is fixed and every figure is worked out by hand. Tunis is UTC+1 all year. Fake names and phones.

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const spec = parse(readFileSync(bundledSpecPath(), "utf8")) as Json;
const ajv = new Ajv2020({ strict: false, validateSchema: false, validateFormats: false });
const matchesContract = ajv.compile({
  ...spec.paths["/v1/reports/results"].get.responses["200"].content["application/json"].schema,
  components: spec.components,
});

const ms = (iso: string) => Date.parse(iso);
/** Noon in Tunis on 15 December. */
const NOW = ms("2026-12-15T11:00:00.000Z");

let h: Env;
let management: { id: string; cookie: string };
let alpha = "";
let bravo = "";
let amine: { id: string };
let bilel: { id: string };
const seed = missionSeed(() => h);

const read = async (name: string, from: string, to: string) => {
  const r = await h.app.inject({
    method: "GET",
    url: `/v1/reports/${name}?from=${from}&to=${to}`,
    remoteAddress: "10.26.0.2",
    headers: { cookie: `session=${management.cookie}` },
  });
  return { status: r.statusCode, headers: r.headers, body: r.json() as Json };
};
const report = async (from: string, to: string, name = "results") => {
  const r = await read(name, from, to);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  if (name === "results") {
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(matchesContract(r.body), JSON.stringify(matchesContract.errors)).toBe(true);
  }
  return r.body;
};

const REASONS = [
  "recipient_absent",
  "phone_unreachable",
  "recipient_refused",
  "address_incorrect",
  "other",
  "lost",
] as const;
type Reasons = Partial<Record<(typeof REASONS)[number], number>>;
const missions = (succeeded: number, reasons: Reasons = {}) => {
  const failed = Object.values(reasons).reduce((a, b) => a + b, 0);
  return {
    missions: succeeded + failed,
    succeeded,
    failed,
    ...Object.fromEntries(REASONS.map((r) => [r, reasons[r] ?? 0])),
  };
};
const orders = (delivered: number, failed: number, awaited: number) => ({
  orders: delivered + failed + awaited,
  delivered,
  failed,
  awaited,
});

/** An order from Alpha to `to`, one mission of `driver` not finished yet. */
const order = async (
  driver: { id: string },
  o: { n?: number; from?: string | null; to?: string | null } = {},
) => {
  const m = await h.delivery(driver.id, { n: o.n ?? 1, orderStatus: "picked_up" });
  await h.q(
    `update core.orders set service = 'standard', departure_zone_id = $2, arrival_zone_id = $3 where id = $1`,
    [m.order, o.from === undefined ? alpha : o.from, o.to === undefined ? bravo : o.to],
  );
  return m;
};
const parcel = (id: string, status: string) =>
  h.q(`update core.parcels set status = $2 where id = $1`, [id, status]);
const lostOnRoad = (o: string, p: string, when: number) =>
  h.q(
    `insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, reason_note, occurred_at)
     values ($1, 'parcel', $2, 'in_transit', 'lost', 'test', $3)`,
    [o, p, at(when)],
  );

/** A scheduled order never picked up, promised for `end`. */
const slot = async (end: number) => {
  const m = await order(amine);
  await h.q(`update core.orders set service = 'scheduled', delivery_slot_end = $2 where id = $1`, [
    m.order,
    at(end),
  ]);
  await parcel(m.parcels[0]!, "to_collect");
};

beforeAll(async () => {
  h = await startDelivery({ reports: true });
  h.clock.now = NOW;
  management = await h.staff("management");
  const zones = (
    await h.q("select id from core.zones where name in ('Alpha', 'Bravo') order by name")
  ).rows as { id: string }[];
  [alpha, bravo] = [zones[0]!.id, zones[1]!.id];
  const driver = async (name: string) => {
    const d = await h.driver();
    await h.q(`update core.accounts set full_name = $2 where id = $1`, [d.id, name]);
    return d;
  };
  amine = await driver("Amine Test");
  bilel = await driver("Bilel Test");

  // Pickups count in the pickup zone (Alpha): Amine makes one, Bilel fails one at a customer who is unreachable.
  const made = await order(amine);
  await seed.finish(made.mission, { kind: "pickup", to: ms("2026-12-02T10:00:00Z") });
  const missed = await order(bilel);
  await seed.finish(missed.mission, {
    kind: "pickup",
    to: ms("2026-12-02T11:00:00Z"),
    endReason: "pickupFailed",
  });
  await seed.failed(missed, bilel.id, ms("2026-12-02T11:00:00Z"), {
    reason: "phoneUnreachable",
    parcel: null,
  });

  // Deliveries count in the delivery zone. Amine hands one over in Bravo, on the day of the promise.
  const good = await order(amine);
  await seed.picked(good.order, ms("2026-12-03T08:00:00Z"));
  await seed.finish(good.mission, { to: ms("2026-12-03T12:00:00Z") });
  await seed.handed(good.order, good.parcels[0]!, amine.id, ms("2026-12-03T12:00:00Z"));
  await parcel(good.parcels[0]!, "handed_over");

  // Two tries: Bilel fails on the 4th, Amine hands over on the 5th, late. One failed mission, one delivered order.
  const twice = await order(bilel);
  await seed.picked(twice.order, ms("2026-12-04T08:00:00Z"));
  await seed.finish(twice.mission, { to: ms("2026-12-04T12:00:00Z") });
  await seed.failed(twice, bilel.id, ms("2026-12-04T12:00:00Z"));
  await seed.finish(await seed.mission(twice.order, amine.id), { to: ms("2026-12-05T12:00:00Z") });
  await seed.handed(twice.order, twice.parcels[0]!, amine.id, ms("2026-12-05T12:00:00Z"));
  await parcel(twice.parcels[0]!, "handed_over");

  // Three parcels, one handed over and two failed for two reasons: one failed mission, under the last reason. The order is delivered in part.
  const mixed = await order(bilel, { n: 3 });
  await seed.picked(mixed.order, ms("2026-12-07T08:00:00Z"));
  await seed.finish(mixed.mission, { to: ms("2026-12-07T12:00:00Z") });
  await seed.handed(mixed.order, mixed.parcels[0]!, bilel.id, ms("2026-12-07T11:30:00Z"));
  await seed.failed(mixed, bilel.id, ms("2026-12-07T11:40:00Z"), {
    reason: "addressIncorrect",
    parcel: mixed.parcels[1],
  });
  await seed.failed(mixed, bilel.id, ms("2026-12-07T11:50:00Z"), {
    reason: "recipientRefused",
    parcel: mixed.parcels[2],
  });
  await parcel(mixed.parcels[0]!, "handed_over");
  await parcel(mixed.parcels[1]!, "returned");
  await parcel(mixed.parcels[2]!, "returned");

  // Lost on the road with no failure declared, no delivery zone recorded: the reason is `lost`, the order failed.
  const lost = await order(amine, { to: null });
  await seed.picked(lost.order, ms("2026-12-08T08:00:00Z"));
  await seed.finish(lost.mission, { to: ms("2026-12-08T12:00:00Z") });
  await lostOnRoad(lost.order, lost.parcels[0]!, ms("2026-12-08T11:00:00Z"));
  await parcel(lost.parcels[0]!, "lost");

  // Returned after a failure, reason `other`; and one still waiting at the depot with its promise passed.
  const back = await order(bilel);
  await seed.picked(back.order, ms("2026-12-09T08:00:00Z"));
  await seed.finish(back.mission, { to: ms("2026-12-09T12:00:00Z") });
  await seed.failed(back, bilel.id, ms("2026-12-09T12:00:00Z"), { reason: "other" });
  await parcel(back.parcels[0]!, "returned");
  const waiting = await order(amine, { to: alpha });
  await seed.picked(waiting.order, ms("2026-12-10T08:00:00Z"));
  await parcel(waiting.parcels[0]!, "at_depot");

  // Later than the read, on its own day: a mission and a promise that no figure below may count.
  const later = await order(amine);
  await seed.finish(later.mission, { kind: "pickup", to: NOW + 3_600_000 });
  await slot(NOW + 3_600_000);
}, 240_000);
afterAll(async () => {
  await h?.stop();
});

const named = (id: string, name: string, ar: string) => ({
  zone_id: id,
  name,
  name_ar: ar,
  name_en: name,
});
const noZone = { zone_id: null, name: null, name_ar: null, name_en: null };

describe("XB12 BO-17 T31: the success and failures report", () => {
  it("BO-17 T31: missions by zone and by driver with one reason per failure, orders by delivery zone, each list summing to its total", async () => {
    expect(await report("2026-12-01", "2026-12-15")).toEqual({
      from: "2026-12-01",
      to: "2026-12-15",
      generated_at: at(NOW),
      missions: {
        total: missions(3, {
          phone_unreachable: 1,
          recipient_absent: 1,
          recipient_refused: 1,
          other: 1,
          lost: 1,
        }),
        by_zone: [
          {
            ...named(bravo, "Bravo", "برافو"),
            ...missions(2, { recipient_absent: 1, recipient_refused: 1, other: 1 }),
          },
          { ...named(alpha, "Alpha", "ألفا"), ...missions(1, { phone_unreachable: 1 }) },
          { ...noZone, ...missions(0, { lost: 1 }) },
        ],
        by_driver: [
          { driver_id: amine.id, name: "Amine Test", has_page: true, ...missions(3, { lost: 1 }) },
          {
            driver_id: bilel.id,
            name: "Bilel Test",
            has_page: true,
            ...missions(0, {
              phone_unreachable: 1,
              recipient_absent: 1,
              recipient_refused: 1,
              other: 1,
            }),
          },
        ],
      },
      orders: {
        total: orders(3, 2, 1),
        by_zone: [
          { ...named(bravo, "Bravo", "برافو"), ...orders(3, 1, 0) },
          { ...named(alpha, "Alpha", "ألفا"), ...orders(0, 0, 1) },
          { ...noZone, ...orders(0, 1, 0) },
        ],
      },
    });
  });

  it("BO-17: agrees with the drivers and the delays reports, on the whole period and on each of its days", async () => {
    const days = Array.from({ length: 15 }, (_, i) => `2026-12-${String(i + 1).padStart(2, "0")}`);
    let seen = 0;
    for (const [from, to] of [["2026-12-01", "2026-12-15"], ...days.map((d) => [d, d])]) {
      const results = await report(from!, to!);
      const drivers = await report(from!, to!, "drivers");
      const delays = await report(from!, to!, "delays");
      const did = (r: Json) => [r.driver_id, r.missions, r.succeeded];
      expect(did(results.missions.total), from).toEqual(did(drivers.total));
      expect(results.missions.by_driver.map(did), from).toEqual(drivers.by_driver.map(did));
      const ended = (r: Json) => [r.zone_id, r.delivered, r.awaited];
      const expected = (r: Json) => [r.zone_id, r.on_time + r.late, r.awaited];
      expect(ended(results.orders.total), from).toEqual(expected(delays.total));
      // a zone with failed orders only is not in the delays report
      const zones = results.orders.by_zone.filter((r: Json) => r.orders > r.failed);
      const byZone = (a: Json, b: Json) => String(a[0]).localeCompare(String(b[0]));
      expect(zones.map(ended).sort(byZone), from).toEqual(
        delays.by_zone.map(expected).sort(byZone),
      );
      seen += drivers.total.missions + delays.total.orders;
    }
    // 8 missions and 4 orders, seen once in the period and once in their day
    expect(seen).toBe(2 * (8 + 4));
  });

  it("BO-17: a mission counts on the Tunis day of its result, an order on the day its promised time ends", async () => {
    const fourth = await report("2026-12-04", "2026-12-04");
    expect(fourth.missions.total).toEqual(missions(0, { recipient_absent: 1 }));
    expect(fourth.orders.total).toEqual(orders(1, 0, 0));
    const fifth = await report("2026-12-05", "2026-12-05");
    expect(fifth.missions.total).toEqual(missions(1));
    expect(fifth.orders.total).toEqual(orders(0, 0, 0));
  });

  it("BO-17: the days are Tunis days at both ends; a promise that ends at midnight belongs to the day it closes", async () => {
    // Midnight in Tunis is 23:00Z.
    for (const end of [
      "2026-11-10T22:59:59.999Z",
      "2026-11-10T23:00:00Z",
      "2026-11-11T23:30:00Z",
    ]) {
      const m = await order(amine);
      await seed.finish(m.mission, { kind: "pickup", to: ms(end) });
      await slot(ms(end));
    }
    const figures = async (day: string) => {
      const r = await report(day, day);
      return [r.missions.total.missions, r.orders.total.orders];
    };
    expect(await figures("2026-11-10")).toEqual([1, 2]);
    expect(await figures("2026-11-11")).toEqual([1, 0]);
    expect(await figures("2026-11-12")).toEqual([1, 1]);
  });

  it("BO-17: nothing after the read counts, though its day is in the period", async () => {
    const today = await report("2026-12-15", "2026-12-15");
    expect(today.missions.total).toEqual(missions(0));
    expect(today.orders.total).toEqual(orders(0, 0, 0));
  });

  it("BO-17 RV-14: every reason of the domain has its own count", async () => {
    for (const [i, reason] of FAILURE_REASONS.entries()) {
      const day = `2026-09-0${i + 1}`;
      const m = await order(bilel);
      await seed.finish(m.mission, { to: ms(`${day}T12:00:00Z`) });
      await seed.failed(m, bilel.id, ms(`${day}T12:00:00Z`), { reason });
      const key = reason.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
      expect((await report(day, day)).missions.total, reason).toEqual(missions(0, { [key]: 1 }));
    }
  });

  // Every state of the domain's table: a new one fails here until the report decides it.
  const ENDS: Record<ParcelStatus, "delivered" | "failed" | "awaited" | "out"> = {
    to_collect: "awaited",
    taken: "awaited",
    at_depot: "awaited",
    in_transit: "awaited",
    delivery_failed: "awaited",
    returning: "failed",
    handed_over: "delivered",
    returned: "failed",
    lost: "failed",
    canceled: "out",
  };

  it("BO-17 RV-14: with the promise passed, an order is delivered, failed, awaited or left out, for every parcel state", async () => {
    const states = Object.keys(PARCEL_NEXT) as ParcelStatus[];
    expect(Object.keys(ENDS).sort()).toEqual([...states].sort());
    for (const [i, status] of states.entries()) {
      const day = `2026-08-${String(i + 1).padStart(2, "0")}`;
      const m = await order(amine);
      await seed.picked(m.order, ms(`${day}T08:00:00Z`));
      await parcel(m.parcels[0]!, status);
      if (ENDS[status] === "delivered")
        await seed.handed(m.order, m.parcels[0]!, amine.id, ms(`${day}T10:00:00Z`));
      const expected = {
        delivered: orders(1, 0, 0),
        failed: orders(0, 1, 0),
        awaited: orders(0, 0, 1),
        out: orders(0, 0, 0),
      }[ENDS[status]];
      expect((await report(day, day)).orders.total, status).toEqual(expected);
    }
  });

  it("BO-17: a canceled order is left out of the orders, its failed pickup stays a failed mission", async () => {
    const m = await order(bilel);
    await seed.picked(m.order, ms("2026-07-01T08:00:00Z"));
    await seed.finish(m.mission, {
      kind: "pickup",
      to: ms("2026-07-01T09:00:00Z"),
      endReason: "pickupFailed",
    });
    await seed.failed(m, bilel.id, ms("2026-07-01T09:00:00Z"), { parcel: null });
    await parcel(m.parcels[0]!, "canceled");
    await h.q(`update core.orders set status = 'canceled' where id = $1`, [m.order]);
    const r = await report("2026-07-01", "2026-07-01");
    expect(r.orders.total).toEqual(orders(0, 0, 0));
    expect(r.missions.total).toEqual(missions(0, { recipient_absent: 1 }));
  });

  it("BO-17: a period with nothing gives zeros and empty lists; a bad period is 400", async () => {
    expect(await report("2025-01-01", "2025-01-31")).toMatchObject({
      missions: { total: missions(0), by_zone: [], by_driver: [] },
      orders: { total: orders(0, 0, 0), by_zone: [] },
    });
    for (const [from, to, reason] of [
      ["2026-12-02", "2026-12-01", "invalid"],
      ["2026-01-01", "2027-01-02", "tooLong"],
    ] as const) {
      const res = await read("results", from, to);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({
        code: "VALIDATION_FAILED",
        fields: [{ name: "to", reason }],
      });
    }
  });

  it("DR32: cashier, driver and merchant are refused by the database itself", async () => {
    for (const role of ["cashier", "driver", "merchant"]) {
      const user = await account(h.testDb, role);
      for (const fn of ["results_report_missions", "results_report_orders"])
        expect(
          await codeOf(
            asApp(
              h.testDb,
              { user, role },
              `select core.${fn}('2026-12-01', '2026-12-31', now())`,
              [],
            ),
          ),
          `${fn} ${role}`,
        ).toBe("42501");
    }
  });
});

import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PARCEL_NEXT, type ParcelStatus } from "@fastgo/domain";
import { parse } from "yaml";
import { bundledSpecPath } from "../http/spec.ts";
import { account, asApp, codeOf } from "./cash-seed.ts";
import { startDelivery, type Env } from "./driver-delivery-setup.ts";
import { at, missionSeed } from "./mission-seed.ts";

// XB3 (BO-17, DR32, T31): the drivers report and the delays report over HTTP and at the database level. The clock is fixed and every figure is
// worked out by hand. Tunis is UTC+1 all year. Fake names, Tunisian-format fake phones.

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const spec = parse(readFileSync(bundledSpecPath(), "utf8")) as Json;
const ajv = new Ajv2020({ strict: false, validateSchema: false, validateFormats: false });
const matchesContract = (path: string, body: unknown) =>
  ajv.compile({
    ...spec.paths[path].get.responses["200"].content["application/json"].schema,
    components: spec.components,
  })(body);

const ms = (iso: string) => Date.parse(iso);
/** The drivers report is read at noon in Tunis on 15 December, the delays report on 20 October: neither sees the other's promises. */
const NOW = ms("2026-12-15T11:00:00.000Z");
const DELAYS_NOW = ms("2026-10-20T11:00:00.000Z");

let h: Env;
let management: { id: string; cookie: string };
const seed = missionSeed(() => h);

beforeAll(async () => {
  h = await startDelivery({ reports: true });
  h.clock.now = NOW;
  management = await h.staff("management");
}, 240_000);
afterAll(async () => {
  await h?.stop();
});

const read = async (url: string, now = NOW) => {
  h.clock.now = now;
  const r = await h.app.inject({
    method: "GET",
    url,
    remoteAddress: "10.26.0.1",
    headers: { cookie: `session=${management.cookie}` },
  });
  return { status: r.statusCode, headers: r.headers, body: r.json() as Json };
};
const report = async (name: "drivers" | "delays", from: string, to: string, now?: number) => {
  const r = await read(`/v1/reports/${name}?from=${from}&to=${to}`, now);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  expect(r.headers["cache-control"]).toBe("no-store");
  expect(matchesContract(`/v1/reports/${name}`, r.body), JSON.stringify(r.body)).toBe(true);
  return r.body;
};

const counts = (
  missions: number,
  succeeded: number,
  deliveries: number,
  timed: number,
  onTime: number,
  claimed: number,
) => ({
  missions,
  succeeded,
  deliveries,
  deliveries_timed: timed,
  deliveries_on_time: onTime,
  deliveries_claimed: claimed,
  ratings: 0,
  stars_total: 0,
});

const claim = (order: string, category = "damage") =>
  h.q(
    category === "contact"
      ? `insert into core.tickets (order_id, category, created_at, updated_at) values ($1, $2, now(), now())`
      : `insert into core.tickets (order_id, opened_by, category) select id, created_by, $2 from core.orders where id = $1`,
    [order, category],
  );

describe("BO-17 T31: the drivers report", () => {
  let amine: { id: string };
  let bilel: { id: string };
  let gone: { id: string };

  beforeAll(async () => {
    const driver = async (name: string) => {
      const d = await h.driver();
      await h.q(`update core.accounts set full_name = $2 where id = $1`, [d.id, name]);
      return d;
    };
    amine = await driver("Amine Test");
    bilel = await driver("Bilel Test");
    gone = await driver("Compte Ferme");
    await driver("Sans Mission");

    const make = (d: { id: string }, n = 1) => h.delivery(d.id, { n });
    const pickup = async (d: { id: string }, to: string, endReason: string | null = null) => {
      const m = await make(d);
      await seed.finish(m.mission, { kind: "pickup", to: ms(to), endReason });
      return m;
    };
    /** One parcel handed over at `handedAt`; with `pickedAt` the order has a promised time (standard: the midnight ending that day). */
    const delivered = async (
      d: { id: string },
      pickedAt: string | null,
      handedAt: string,
      finishedAt = handedAt,
    ) => {
      const m = await make(d);
      if (pickedAt) await seed.picked(m.order, ms(pickedAt));
      await seed.finish(m.mission, { from: ms(handedAt) - 3_600_000, to: ms(finishedAt) });
      await seed.handed(m.order, m.parcels[0]!, d.id, ms(handedAt));
      return m;
    };

    // Amine: a pickup made and one failed; on time, exactly on time, late, without a promise.
    // a claim on an order where Amine made the pickup only is not one of Amine's deliveries with a claim
    await claim((await pickup(amine, "2026-12-05T10:00:00Z")).order);
    await pickup(amine, "2026-12-05T12:00:00Z", "pickupFailed");
    await delivered(amine, "2026-12-10T09:00:00Z", "2026-12-10T14:00:00Z");
    await delivered(amine, "2026-12-09T09:00:00Z", "2026-12-09T23:00:00Z");
    await delivered(amine, "2026-12-07T09:00:00Z", "2026-12-09T10:00:00Z");
    await delivered(amine, null, "2026-12-08T10:00:00Z");
    // one parcel handed over, one failed: a delivery, not a success, with a claim
    const mixed = await make(amine, 2);
    await seed.picked(mixed.order, ms("2026-12-11T08:00:00Z"));
    await seed.finish(mixed.mission, {
      from: ms("2026-12-11T09:00:00Z"),
      to: ms("2026-12-11T11:00:00Z"),
    });
    await seed.handed(mixed.order, mixed.parcels[1]!, amine.id, ms("2026-12-11T10:00:00Z"));
    await seed.failed(mixed, amine.id, ms("2026-12-11T11:00:00Z"));
    await claim(mixed.order);
    // handed over on the 12th, closed by staff on the 13th; a contact request is not a claim
    const closedLate = await delivered(
      amine,
      "2026-12-12T08:00:00Z",
      "2026-12-12T10:00:00Z",
      "2026-12-13T10:00:00Z",
    );
    await claim(closedLate.order, "contact");

    // Two tries of one order: Bilel fails the first, the closed account hands it over the next day, late. One claim on the order.
    const twice = await make(bilel);
    await seed.picked(twice.order, ms("2026-12-02T08:00:00Z"));
    await seed.finish(twice.mission, {
      from: ms("2026-12-02T09:00:00Z"),
      to: ms("2026-12-02T10:00:00Z"),
    });
    await seed.failed(twice, bilel.id, ms("2026-12-02T10:00:00Z"));
    const retry = await seed.mission(twice.order, gone.id);
    await seed.finish(retry, {
      from: ms("2026-12-03T09:00:00Z"),
      to: ms("2026-12-03T10:00:00Z"),
    });
    await seed.handed(twice.order, twice.parcels[0]!, gone.id, ms("2026-12-03T10:00:00Z"));
    await claim(twice.order);
    // Bilel's pickups on the edges of the Tunis days, and one after the read.
    await pickup(bilel, "2026-11-30T22:59:59.999Z");
    await pickup(bilel, "2026-11-30T23:00:00.000Z");
    await pickup(bilel, "2026-12-04T22:59:59.999Z");
    await pickup(bilel, "2026-12-04T23:00:00.000Z");
    await pickup(bilel, at(NOW + 1000));

    await h.q(
      `update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, phone_verified_at = null where id = $1`,
      [gone.id],
    );
  });

  it("BO-17 T31: one row per driver with a mission, most first, no name after the account is closed; the rows sum to the total", async () => {
    const b = await report("drivers", "2026-12-01", "2026-12-15");
    expect(b).toEqual({
      from: "2026-12-01",
      to: "2026-12-15",
      generated_at: at(NOW),
      total: counts(13, 10, 8, 5, 3, 3),
      by_driver: [
        { driver_id: amine.id, name: "Amine Test", has_page: true, ...counts(8, 6, 6, 4, 3, 1) },
        { driver_id: bilel.id, name: "Bilel Test", has_page: true, ...counts(4, 3, 1, 0, 0, 1) },
        { driver_id: gone.id, name: null, has_page: false, ...counts(1, 1, 1, 1, 0, 1) },
      ],
    });
  });

  // A closed account is erased (no name), so the driver with a name and no page is one with no phone: screen A13 lists neither.
  it("BO-17: a named account that the driver list does not show has no page", async () => {
    const setPhone = (phone: string | null) =>
      h.q(`update core.accounts set phone_e164 = $2, phone_verified_at = null where id = $1`, [
        bilel.id,
        phone,
      ]);
    const { phone } = await h.one(`select phone_e164 as phone from core.accounts where id = $1`, [
      bilel.id,
    ]);
    await setPhone(null);
    try {
      const b = await report("drivers", "2026-12-01", "2026-12-15");
      expect(b.by_driver.find((r: Json) => r.driver_id === bilel.id)).toMatchObject({
        name: "Bilel Test",
        has_page: false,
      });
    } finally {
      await setPhone(phone as string);
    }
  });

  it("BO-17: the days are Tunis days; a delivery is dated by its hand-over, not by the day staff closed it", async () => {
    // 1 to 4 December: the failed try, and Bilel's pickups from 00:00 of the 1st to 23:59:59.999 of the 4th.
    const early = await report("drivers", "2026-12-01", "2026-12-04");
    expect(early.by_driver.map((r: Json) => [r.driver_id, r.missions])).toEqual([
      [bilel.id, 3],
      [gone.id, 1],
    ]);
    const handedDay = await report("drivers", "2026-12-12", "2026-12-12");
    expect(handedDay.total).toEqual(counts(1, 1, 1, 1, 1, 0));
    const closedDay = await report("drivers", "2026-12-13", "2026-12-13");
    expect(closedDay.total).toEqual(counts(0, 0, 0, 0, 0, 0));
  });

  it("BO-17: a driver's counts are those of GET /v1/drivers/{id}/performance on the same 30 days", async () => {
    const b = await report("drivers", "2026-11-16", "2026-12-15");
    expect(b.by_driver.map((r: Json) => r.driver_id)).toContain(bilel.id);
    for (const d of [amine, bilel]) {
      const p = await read(`/v1/drivers/${d.id}/performance`);
      expect(p.status, JSON.stringify(p.body)).toBe(200);
      expect([p.body.from, p.body.to]).toEqual(["2026-11-16", "2026-12-15"]);
      const row = b.by_driver.find((r: Json) => r.driver_id === d.id);
      for (const key of ["missions", "succeeded", "deliveries_timed", "deliveries_on_time"])
        expect(row[key], key).toBe(p.body[key]);
    }
  });
});

const tally = (orders: number, onTime: number, late: number, awaited: number) => ({
  orders,
  on_time: onTime,
  late,
  awaited,
});

describe("BO-17 T31: the delays report", () => {
  let alpha = "";
  let bravo = "";
  let driver: { id: string };

  /** An order of an offer in a delivery zone. Picked up, its parcels taken, unless said otherwise; handed over in the order given. */
  const order = async (o: {
    service: "express" | "standard" | "scheduled";
    zone?: string;
    picked?: string;
    slotEnd?: string;
    parcels?: ParcelStatus[];
    handed?: string[];
    status?: string;
  }) => {
    const states = o.parcels ?? (o.handed ? o.handed.map(() => "handed_over") : ["taken"]);
    const m = await h.delivery(driver.id, {
      n: states.length,
      orderStatus: o.status ?? (o.picked ? "picked_up" : "confirmed"),
    });
    await h.q(
      `update core.orders set service = $2, arrival_zone_id = $3, delivery_slot_end = $4 where id = $1`,
      [m.order, o.service, o.zone ?? null, o.slotEnd ?? null],
    );
    for (const [i, status] of states.entries())
      await h.q(`update core.parcels set status = $2 where id = $1`, [m.parcels[i], status]);
    if (o.picked) await seed.picked(m.order, ms(o.picked));
    for (const [i, handedAt] of (o.handed ?? []).entries())
      await seed.handed(m.order, m.parcels[i]!, driver.id, ms(handedAt));
  };

  const delays = (from: string, to: string) => report("delays", from, to, DELAYS_NOW);

  beforeAll(async () => {
    const rows = (
      await h.q("select id from core.zones where name in ('Alpha', 'Bravo') order by name")
    ).rows as { id: string }[];
    [alpha, bravo] = [rows[0]!.id, rows[1]!.id];
    driver = await h.driver();

    // Standard: the promise is the midnight ending the day of the pickup, so it belongs to 5 October.
    await order({
      service: "standard",
      zone: alpha,
      picked: "2026-10-05T09:00:00Z",
      handed: ["2026-10-05T15:00:00Z"],
    });
    // Express (12 hours): exactly on time, then late.
    await order({
      service: "express",
      zone: alpha,
      picked: "2026-10-06T08:00:00Z",
      handed: ["2026-10-06T20:00:00Z"],
    });
    await order({
      service: "express",
      zone: bravo,
      picked: "2026-10-07T08:00:00Z",
      handed: ["2026-10-07T21:00:00Z"],
    });
    // Scheduled never picked up, the slot passed: awaited.
    await order({
      service: "scheduled",
      zone: bravo,
      slotEnd: "2026-10-08T12:00:00Z",
      parcels: ["to_collect"],
    });
    // no zone recorded, still on the road: awaited
    await order({ service: "standard", picked: "2026-10-09T09:00:00Z" });
    // delivered in part: judged by the last hand-over, late; the third parcel goes back
    await order({
      service: "standard",
      zone: alpha,
      picked: "2026-10-10T09:00:00Z",
      parcels: ["handed_over", "handed_over", "returning"],
      handed: ["2026-10-10T10:00:00Z", "2026-10-11T10:00:00Z"],
    });
    // picked up before 1 October, promised inside it
    await order({
      service: "express",
      picked: "2026-09-30T18:00:00Z",
      handed: ["2026-10-01T05:00:00Z"],
    });
    // left out: returned, lost, canceled, an Express not picked up, and two promises after the read
    await order({
      service: "standard",
      zone: alpha,
      picked: "2026-10-12T09:00:00Z",
      parcels: ["returned"],
    });
    await order({
      service: "standard",
      zone: alpha,
      picked: "2026-10-12T09:00:00Z",
      parcels: ["lost"],
    });
    await order({
      service: "scheduled",
      zone: alpha,
      slotEnd: "2026-10-13T12:00:00Z",
      parcels: ["to_collect"],
      status: "canceled",
    });
    await order({ service: "express", zone: alpha, parcels: ["to_collect"] });
    await order({ service: "express", zone: alpha, picked: "2026-10-20T05:00:00Z" });
    await order({
      service: "scheduled",
      zone: alpha,
      slotEnd: "2026-10-25T12:00:00Z",
      parcels: ["to_collect"],
    });
  });

  it("BO-17 T31: promised times passed in the period, by offer and by delivery zone, each summing to the total", async () => {
    expect(await delays("2026-10-01", "2026-10-31")).toEqual({
      from: "2026-10-01",
      to: "2026-10-31",
      generated_at: at(DELAYS_NOW),
      total: tally(7, 3, 2, 2),
      by_service: [
        { service: "express", ...tally(3, 2, 1, 0) },
        { service: "standard", ...tally(3, 1, 1, 1) },
        { service: "scheduled", ...tally(1, 0, 0, 1) },
      ],
      by_zone: [
        { zone_id: alpha, name: "Alpha", name_ar: "ألفا", name_en: "Alpha", ...tally(3, 2, 1, 0) },
        { zone_id: bravo, name: "Bravo", name_ar: "برافو", name_en: "Bravo", ...tally(2, 0, 1, 1) },
        { zone_id: null, name: null, name_ar: null, name_en: null, ...tally(2, 1, 0, 1) },
      ],
    });
  });

  // Every state of the domain's table: a new one fails here until the report decides it.
  const OPEN: Record<ParcelStatus, "awaited" | "out" | "handed"> = {
    to_collect: "awaited",
    taken: "awaited",
    at_depot: "awaited",
    in_transit: "awaited",
    delivery_failed: "awaited",
    returning: "out",
    handed_over: "handed",
    returned: "out",
    lost: "out",
    canceled: "out",
  };

  it("BO-17: with the promise passed, a parcel is awaited, left out or judged by its hand-over, for every parcel state", async () => {
    const states = Object.keys(PARCEL_NEXT) as ParcelStatus[];
    expect(Object.keys(OPEN).sort()).toEqual([...states].sort());
    for (const [i, status] of states.entries()) {
      const day = `2026-08-${String(i + 1).padStart(2, "0")}`;
      await order({
        service: "scheduled",
        slotEnd: `${day}T12:00:00Z`,
        parcels: [status],
        // handed over an hour after the slot: late
        handed: OPEN[status] === "handed" ? [`${day}T13:00:00Z`] : undefined,
        status: "confirmed",
      });
      const expected = {
        awaited: tally(1, 0, 0, 1),
        out: tally(0, 0, 0, 0),
        handed: tally(1, 0, 1, 0),
      }[OPEN[status]];
      expect((await delays(day, day)).total, status).toEqual(expected);
    }
  });

  it("BO-17: the longest promise the settings accept, 30 days, is still found", async () => {
    const setDays = (days: number) =>
      h.q(`update core.pricing_settings set promise_standard_days = $1`, [days]);
    const before = (await h.one(`select promise_standard_days as days from core.pricing_settings`))
      .days as number;
    await setDays(30);
    try {
      // picked up on 20 August, promised at the midnight ending 18 September
      await order({ service: "standard", picked: "2026-08-20T09:00:00Z" });
      expect((await delays("2026-09-18", "2026-09-18")).total).toEqual(tally(1, 0, 0, 1));
    } finally {
      await setDays(before);
    }
  });

  it("BO-17: a Standard order picked up on day D is counted on D and not on D+1", async () => {
    const d = await delays("2026-10-05", "2026-10-05");
    expect(d.total).toEqual(tally(1, 1, 0, 0));
    expect(d.by_service[1]).toEqual({ service: "standard", ...tally(1, 1, 0, 0) });
    const next = await delays("2026-10-06", "2026-10-06");
    expect(next.total).toEqual(tally(1, 1, 0, 0));
    expect(next.by_service[1]).toEqual({ service: "standard", ...tally(0, 0, 0, 0) });
  });
});

describe("BO-17 DR32: both reports", () => {
  it("BO-17: a period with nothing gives zeros and empty lists", async () => {
    const drivers = await report("drivers", "2025-01-01", "2025-01-31");
    expect(drivers).toMatchObject({ total: counts(0, 0, 0, 0, 0, 0), by_driver: [] });
    const delays = await report("delays", "2025-01-01", "2025-01-31");
    expect(delays).toMatchObject({ total: tally(0, 0, 0, 0), by_zone: [] });
    expect(delays.by_service.map((r: Json) => r.orders)).toEqual([0, 0, 0]);
  });

  it("BO-17: a bad period is 400", async () => {
    for (const name of ["drivers", "delays"])
      for (const [from, to, reason] of [
        ["2026-12-02", "2026-12-01", "invalid"],
        ["2026-01-01", "2027-01-02", "tooLong"],
      ] as const) {
        const res = await read(`/v1/reports/${name}?from=${from}&to=${to}`);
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
      for (const fn of ["drivers_report", "delays_report"])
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

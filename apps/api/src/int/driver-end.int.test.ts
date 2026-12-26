import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createRedis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { Db } from "../db/index.ts";
import { ORIGIN, startDelivery, type Env, type Res } from "./driver-delivery-setup.ts";
import { expectDbError } from "./harness.ts";

// Slice ZB3 (BO-11, DR19, R702): the end of a driver. Logistique and Admin close an access, reopen it, correct the name and cancel an open
// phone registration. Fake names, Tunisian-format fake phones. The rights of the four routes: rights-matrix.int.test.ts (DR19).

const HOUR = 3_600_000;
type Staff = { id: string; cookie: string };
type Item = Record<string, unknown> & { driver_id: string; name: string };

let h: Env;
let log: Staff;
beforeAll(async () => {
  h = await startDelivery();
  log = await h.staff("logistics");
}, 240_000);
afterAll(() => h?.stop());

const call = (
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
  url: string,
  body?: unknown,
  who: Staff = log,
): Promise<Res> =>
  h.app.inject({
    method,
    url,
    remoteAddress: "10.27.0.1",
    ...(body === undefined ? {} : { payload: body as object }),
    headers: { cookie: `session=${who.cookie}`, origin: ORIGIN },
  }) as unknown as Promise<Res>;
const close = (id: string) => call("POST", `/v1/drivers/${id}/close`);
const reopen = (id: string) => call("POST", `/v1/drivers/${id}/reopen`);
const reasons = (r: Res) => {
  const e = r.json().error;
  return [
    r.statusCode,
    e.code,
    ...e.fields.map((f: { name: string; reason: string }) => `${f.name}:${f.reason}`),
  ];
};
const ok = (r: Res): Item => {
  expect(r.statusCode, JSON.stringify(r.json())).toBe(200);
  return r.json() as Item;
};
const stored = (id: string) =>
  h.one("select status, full_name, phone_e164, closed_at from core.accounts where id = $1", [id]);
const audits = async (id: string) =>
  (
    await h.q(
      "select action, actor_role, details from gestion.audit_events where entity_id = $1 order by at, ctid",
      [id],
    )
  ).rows as { action: string; actor_role: string; details: unknown }[];
/** Every id of the list, whatever the pages. */
async function listed(query = ""): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | null = null;
  do {
    const r = ok(
      await call("GET", `/v1/drivers?limit=100${query}${cursor ? `&cursor=${cursor}` : ""}`),
    ) as unknown as { items: Item[]; next_cursor: string | null };
    ids.push(...r.items.map((i) => i.driver_id));
    cursor = r.next_cursor;
  } while (cursor);
  return ids;
}
/** A driver made by the API: a name, a number, no phone enrolled. */
let seq = 0;
const newDriver = async (name = "Nizar Test") => {
  const phone = `+2165${String(8_100_000 + ++seq)}`;
  const r = await call("POST", "/v1/drivers", { name, phone });
  expect(r.statusCode).toBe(201);
  return { id: r.json().driver_id as string, phone };
};
/** A cash session of a driver, in one state. `counted` was counted `hoursAgo` on the API's clock. */
const session = async (
  driver: string,
  status: "open" | "declared" | "counted" | "gapPending" | "closed",
  o: { counted?: number; hoursAgo?: number } = {},
) => {
  const at = new Date(h.clock.now - (o.hoursAgo ?? 1) * HOUR).toISOString();
  const by = (await h.staff("cashier")).id;
  const declared = status !== "open";
  const counted = !["open", "declared"].includes(status);
  const answered = ["gapPending", "closed"].includes(status);
  const amount = o.counted ?? 5000;
  await h.q(
    `insert into gestion.cash_sessions (driver_id, status, opened_at, declared_millimes, declared_at, counted_millimes,
       expected_at_count_millimes, counted_at, counted_by, count_reason, driver_confirmed_at, driver_agreed, closed_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [
      driver,
      status,
      at,
      declared ? 5000 : null,
      declared ? at : null,
      counted ? amount : null,
      counted ? 5000 : null,
      counted ? at : null,
      counted ? by : null,
      counted && amount !== 5000 ? "Billet manquant" : null,
      answered ? at : null,
      answered ? true : null,
      status === "closed" ? at : null,
    ],
  );
};

describe("ZB3 BO-11 DR19: closing a driver's access", () => {
  it("BO-11 DR19: ends the session, removes the phone, takes the driver off duty and out of the choices, keeps who they are", async () => {
    const d = await h.driver();
    const vehicle = (
      await h.one(
        "insert into core.vehicles (kind, name, driver_id, created_at) values ('moto', 'Moto Test', $1, now()) returning id",
        [d.id],
      )
    ).id as string;
    expect((await h.list(d)).statusCode).toBe(200);
    const before = await stored(d.id);

    const item = ok(await close(d.id));
    expect(item).toMatchObject({
      driver_id: d.id,
      name: "Karim Ben Salah",
      phone: before.phone_e164,
      on_duty: false,
      device_platform: null,
      vehicle: null,
      access_closed_at: new Date(h.clock.now).toISOString(),
    });
    expect((await h.list(d)).statusCode).toBe(401);
    expect(await stored(d.id)).toMatchObject({
      status: "closed",
      full_name: before.full_name,
      phone_e164: before.phone_e164,
    });
    expect(
      (await h.one("select driver_id from core.vehicles where id = $1", [vehicle])).driver_id,
    ).toBeNull();
    expect(
      (
        await h.one(
          "select count(*)::int as n from core.driver_devices where driver_id = $1 and removed_at is null",
          [d.id],
        )
      ).n,
    ).toBe(0);

    expect(await listed()).not.toContain(d.id);
    expect(await listed("&closed=true")).toContain(d.id);
    // still read: the page, the figures, the hours
    expect(ok(await call("GET", `/v1/drivers/${d.id}`)).name).toBe("Karim Ben Salah");
    for (const part of ["profile", "performance", "ratings", "planning", "cash"])
      expect((await call("GET", `/v1/drivers/${d.id}/${part}`)).statusCode, part).toBe(200);

    expect((await audits(d.id)).at(-1)).toEqual({
      action: "driver.access.closed",
      actor_role: "logistics",
      details: { phone_removed: true, registration_canceled: false, vehicle_id: vehicle },
    });
    expect((await audits(vehicle)).at(-1)).toMatchObject({ action: "vehicle.changed" });
    // replay by state: the same answer, no second line in the log
    const lines = (await audits(d.id)).length;
    h.clock.now += 1000;
    expect(ok(await close(d.id)).access_closed_at).toBe(item.access_closed_at);
    expect(await audits(d.id)).toHaveLength(lines);
  });

  it("#295 T13 LIV-02: a driver closed by staff sends positions with the old session: 401, the definer says forbidden, nothing stored", async () => {
    const d = await h.driver(); // on duty
    const redis = createRedis(h.redisUrl);
    const app = new Db(h.url("fastgo_app"), 1);
    try {
      const from = (
        await h.one(
          "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
          [d.id],
        )
      ).v as string;
      const cookie = await new SessionStore(redis).create(d.id, true, from, {
        deviceId: d.device,
        bearer: false,
      });
      const point = () => ({
        event_id: randomUUID(),
        occurred_at: new Date(h.clock.now - 60_000).toISOString(), // taken on duty, before the closing
        lat: 36.8065,
        lng: 10.1815,
        accuracy_m: 12.5,
      });
      const send = async (headers: Record<string, string>) =>
        (
          await h.app.inject({
            method: "POST",
            url: "/v1/positions",
            remoteAddress: "10.27.0.2",
            payload: { items: [point()] },
            headers,
          })
        ).statusCode;
      const transports = [
        ["cookie", { cookie: `session=${cookie}`, origin: ORIGIN }],
        ["bearer", { authorization: `Bearer ${d.bearer}` }],
      ] as const;
      const count = async () =>
        (
          await h.one("select count(*)::int as n from core.driver_positions where driver_id = $1", [
            d.id,
          ])
        ).n as number;
      // CONTROL: both sessions record a point before the closing
      for (const [name, headers] of transports)
        expect([name, await send(headers)]).toEqual([name, 200]);
      expect(await count()).toBe(2);
      // drivers are never suspended: the customers' definer does not know a driver account
      const admin = (await h.staff("admin")).id;
      await expectDbError(
        app.withActor({ accountId: admin, userId: admin, role: "admin" }, (tx) =>
          tx.execute(sql`select core.set_customer_suspension(${d.id}::uuid, true, 'x', now())`),
        ),
        /customer not found/,
      );

      ok(await close(d.id));
      for (const [name, headers] of transports)
        expect([name, await send(headers)]).toEqual([name, 401]);
      await expectDbError(
        app.withActor({ accountId: d.id, userId: d.id, role: "driver" }, (tx) =>
          tx.execute(
            sql`select core.record_positions(${JSON.stringify([point()])}::jsonb, ${new Date(h.clock.now).toISOString()}::timestamptz)`,
          ),
        ),
        /forbidden/,
      );
      expect(await count()).toBe(2);
    } finally {
      await app.close();
      redis.disconnect();
    }
  });

  it("DR19: no new offer: a closed driver is refused by the assignment, as an unknown one", async () => {
    const d = await h.driver();
    const other = await h.driver();
    const m = await h.delivery(other.id);
    await h.q("delete from core.missions where id = $1", [m.mission]);
    ok(await close(d.id));
    const r = await call("POST", "/v1/dispatch/assignments", {
      order_id: m.order,
      driver_id: d.id,
    });
    expect(r.statusCode).toBeGreaterThanOrEqual(400);
    expect(
      (await h.one("select count(*)::int as n from core.missions where driver_id = $1", [d.id])).n,
    ).toBe(0);
  });

  it("BO-11: refused while an offer or a mission is open, with nothing written", async () => {
    for (const missionStatus of ["proposed", "accepted", "arrived"]) {
      const d = await h.driver();
      await h.delivery(d.id, { missionStatus, parcelStatus: "at_depot" });
      expect(reasons(await close(d.id)), missionStatus).toEqual([
        409,
        "STATE_CONFLICT",
        "driver:openMission",
      ]);
      expect((await stored(d.id)).status).toBe("active");
      expect((await h.list(d)).statusCode).toBe(200);
    }
    // an ended one holds nobody back
    const d = await h.driver();
    const m = await h.delivery(d.id, { missionStatus: "accepted", parcelStatus: "at_depot" });
    await h.q("update core.missions set end_reason = 'withdrawn' where id = $1", [m.mission]);
    ok(await close(d.id));
  });

  /** An order whose pickup `picker` finished; `carrier` finished a delivery of it later. */
  const carried = async (picker: string, carrier: string | null, parcelStatus: string) => {
    const m = await h.delivery(picker, { missionStatus: "accepted", parcelStatus });
    const finish = "status = 'finished', finished_at = now()";
    await h.q(
      `update core.missions set kind = 'pickup', ${finish}, accepted_at = now() - interval '2 hours' where id = $1`,
      [m.mission],
    );
    if (carrier) await deliveredBy(m.order, carrier, "1 hour");
    return m;
  };
  const deliveredBy = async (order: string, driver: string, ago: string) =>
    (
      await h.one(
        `insert into core.missions (order_id, driver_id, kind, status, offered_at, accepted_at, finished_at)
         values ($1, $2, 'delivery', 'finished', now() - $3::interval, now() - $3::interval, now()) returning id`,
        [order, driver, ago],
      )
    ).id as string;
  const failed = async (order: string, parcel: string, mission: string, driver: string) =>
    h.q(
      `insert into core.mission_failures (order_id, mission_id, parcel_id, driver_id, client_event_id, reason_code, photo_id, occurred_at, received_at)
       values ($1, $2, $3, $4, gen_random_uuid(), 'recipientAbsent', $5, now(), now())`,
      [order, mission, parcel, driver, await h.photo(driver, mission)],
    );
  const HELD = [409, "STATE_CONFLICT", "driver:parcelsHeld"];

  it("BO-11: parcels picked up hold back who picked them up, until the depot or the road of another driver", async () => {
    for (const next of ["at_depot", "in_transit"]) {
      const [a, b] = [await h.driver(), await h.driver()];
      const m = await carried(a.id, b.id, "taken");
      expect(reasons(await close(a.id)), next).toEqual(HELD);
      await h.q("update core.parcels set status = $2 where order_id = $1", [m.order, next]);
      ok(await close(a.id));
      if (next === "in_transit") expect(reasons(await close(b.id))).toEqual(HELD);
      else ok(await close(b.id));
    }
  });

  it("BO-11: a failed parcel holds back the driver who failed it, not the next driver of the order", async () => {
    const [a, b] = [await h.driver(), await h.driver()];
    const m = await carried(a.id, null, "delivery_failed");
    const [p1, p2] = m.parcels;
    const first = await deliveredBy(m.order, a.id, "1 hour");
    for (const p of [p1!, p2!]) await failed(m.order, p, first, a.id);
    // the first parcel went back to the depot and the second driver handed it over; the other one never left the first driver
    await h.q("update core.parcels set status = 'handed_over' where id = $1", [p1]);
    await deliveredBy(m.order, b.id, "10 minutes");
    expect(reasons(await close(a.id))).toEqual(HELD);
    ok(await close(b.id));
    await h.q("update core.parcels set status = 'at_depot' where id = $1", [p2]);
    ok(await close(a.id));
  });

  it("BO-11 BO-06: a return decided while the driver still has the parcel holds them back; one from the depot does not", async () => {
    for (const depot of [false, true]) {
      const d = await h.driver();
      const m = await carried(d.id, null, "delivery_failed");
      await h.q("update core.missions set kind = 'delivery' where id = $1", [m.mission]);
      for (const p of m.parcels) await failed(m.order, p, m.mission, d.id);
      const ops = await h.staff("operations");
      for (const p of m.parcels) {
        if (depot)
          ok(await call("POST", `/v1/parcels/${p}/retry`, { from: "delivery_failed" }, ops));
        ok(
          await call(
            "POST",
            `/v1/parcels/${p}/return`,
            { from: depot ? "at_depot" : "delivery_failed", reason: "Retour test" },
            ops,
          ),
        );
      }
      if (depot) ok(await close(d.id));
      else expect(reasons(await close(d.id))).toEqual(HELD);
    }
  });

  it("R702 R704: refused while a cash session is open: not handed over, not confirmed by the driver, or a gap not decided", async () => {
    for (const [status, o] of [
      ["open", {}],
      ["declared", {}],
      ["counted", {}],
      ["counted", { counted: 4000, hoursAgo: 60 }],
      ["gapPending", { counted: 4000 }],
    ] as const) {
      const d = await h.driver();
      await session(d.id, status, o);
      expect(reasons(await close(d.id)), `${status} ${JSON.stringify(o)}`).toEqual([
        409,
        "STATE_CONFLICT",
        "driver:openCashSession",
      ]);
    }
    const done = await h.driver();
    await session(done.id, "closed");
    ok(await close(done.id));
  });

  it("R702: a right count the driver never confirms stops holding them back after the delay of cash_answer_hours", async () => {
    const d = await h.driver();
    const hours = (await h.one("select cash_answer_hours as n from core.pricing_settings"))
      .n as number;
    await session(d.id, "counted", { hoursAgo: hours - 1 });
    expect(reasons(await close(d.id))[0]).toBe(409);
    h.clock.now += HOUR;
    ok(await close(d.id));
  });

  it("BO-11: every reason is said at once", async () => {
    const d = await h.driver();
    await h.delivery(d.id, { missionStatus: "accepted", parcelStatus: "at_depot" });
    await carried(d.id, null, "taken");
    await session(d.id, "open");
    expect(reasons(await close(d.id))).toEqual([
      409,
      "STATE_CONFLICT",
      "driver:openMission",
      "driver:parcelsHeld",
      "driver:openCashSession",
    ]);
  });

  it("DR19: an assignment and a closing at the same moment: never a mission of a closed driver", async () => {
    const d = await h.driver();
    const other = await h.driver();
    const m = await h.delivery(other.id);
    await h.q("delete from core.missions where id = $1", [m.mission]);
    // The assignment holds the driver's account (FOR SHARE), as core.assign_mission does, and commits its mission while the closing waits.
    const tx = new pg.Client({ connectionString: h.url("postgres") });
    await tx.connect();
    await tx.query("begin");
    await tx.query("select 1 from core.accounts where id = $1 for share", [d.id]);
    const closing = close(d.id);
    await vi.waitFor(
      async () =>
        expect(
          (
            await h.one(
              "select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and query like '%close_driver%' and pid <> pg_backend_pid()",
            )
          ).n,
        ).toBe(1),
      { timeout: 20_000 },
    );
    await tx.query(
      "insert into core.missions (order_id, driver_id, kind, status, offered_at) values ($1, $2, 'delivery', 'proposed', now())",
      [m.order, d.id],
    );
    await tx.query("commit");
    await tx.end();
    expect(reasons(await closing)).toContain("driver:openMission");
    expect((await stored(d.id)).status).toBe("active");
  });

  it("BO-11: a closed access refuses the profile, the hours, the name and a phone registration; an unknown driver is 404", async () => {
    const { id, phone } = await newDriver();
    ok(await close(id));
    const closed = [409, "STATE_CONFLICT", "driver:accessClosed"];
    expect(reasons(await call("PATCH", `/v1/drivers/${id}/profile`, { zones: [] }))).toEqual(
      closed,
    );
    expect(reasons(await call("PUT", `/v1/drivers/${id}/weekly-hours`, { shifts: [] }))).toEqual(
      closed,
    );
    expect(reasons(await call("PATCH", `/v1/drivers/${id}`, { name: "Autre Nom" }))).toEqual(
      closed,
    );
    expect(reasons(await call("POST", `/v1/drivers/${id}/phone-registration`, { phone }))).toEqual(
      closed,
    );
    for (const unknown of [randomUUID(), log.id]) {
      expect((await close(unknown)).statusCode).toBe(404);
      expect((await reopen(unknown)).statusCode).toBe(404);
      expect(
        (await call("PATCH", `/v1/drivers/${unknown}`, { name: "Autre Nom" })).statusCode,
      ).toBe(404);
      expect((await call("DELETE", `/v1/drivers/${unknown}/phone-registration`)).statusCode).toBe(
        404,
      );
    }
  });

  it("ESP-07: the messages the driver wrote to customers are kept (only the closing of a customer's account erases)", async () => {
    const d = await h.driver();
    const m = await h.delivery(d.id, { missionStatus: "accepted", parcelStatus: "at_depot" });
    await h.q(
      "insert into core.delivery_messages (order_id, mission_id, author_id, sender, body, sent_at) values ($1, $2, $3, 'driver', 'Je suis en bas', now())",
      [m.order, m.mission, d.id],
    );
    await h.q("update core.missions set status = 'finished', finished_at = now() where id = $1", [
      m.mission,
    ]);
    ok(await close(d.id));
    expect(
      (
        await h.one("select count(*)::int as n from core.delivery_messages where author_id = $1", [
          d.id,
        ])
      ).n,
    ).toBe(1);
  });
});

describe("ZB3 BO-11 DR19: reopening, the name, the registration", () => {
  it("BO-11: a reopened driver is back on the list with their number, no phone, and registers one again", async () => {
    const d = await h.driver();
    const { phone_e164: phone } = await stored(d.id);
    ok(await close(d.id));
    const item = ok(await reopen(d.id));
    expect(item).toMatchObject({ access_closed_at: null, device_platform: null, phone });
    expect(await listed()).toContain(d.id);
    expect(await listed("&closed=true")).not.toContain(d.id);
    // the old session stays dead
    expect((await h.list(d)).statusCode).toBe(401);
    expect(
      (await call("POST", `/v1/drivers/${d.id}/phone-registration`, { phone })).statusCode,
    ).toBe(200);
    expect((await audits(d.id)).map((a) => a.action)).toContain("driver.access.reopened");
    const lines = (await audits(d.id)).length;
    ok(await reopen(d.id));
    expect(await audits(d.id)).toHaveLength(lines);
  });

  it("DR19: corrects the name, trimmed; the log says it without the names; the same name again changes nothing", async () => {
    const { id } = await newDriver("Nizr Test");
    expect(ok(await call("PATCH", `/v1/drivers/${id}`, { name: "  Nizar Test " })).name).toBe(
      "Nizar Test",
    );
    const said = (await audits(id)).at(-1);
    expect(said).toEqual({ action: "driver.name.changed", actor_role: "logistics", details: {} });
    const lines = (await audits(id)).length;
    ok(await call("PATCH", `/v1/drivers/${id}`, { name: "Nizar Test" }));
    expect(await audits(id)).toHaveLength(lines);
    expect(reasons(await call("PATCH", `/v1/drivers/${id}`, { name: "   " }))).toEqual([
      400,
      "VALIDATION_FAILED",
      "name:required",
    ]);
  });

  it("LIV-01 DR19: cancels an open registration; with none open, nothing is written", async () => {
    const { id, phone } = await newDriver();
    expect(
      ok(await call("POST", `/v1/drivers/${id}/phone-registration`, { phone }))
        .phone_registration_until,
    ).not.toBeNull();
    expect(
      ok(await call("DELETE", `/v1/drivers/${id}/phone-registration`)).phone_registration_until,
    ).toBeNull();
    expect(
      (
        await h.one("select core.driver_registration_open($1, $2) as ok", [
          phone,
          new Date(h.clock.now),
        ])
      ).ok,
    ).toBe(false);
    expect((await audits(id)).at(-1)).toEqual({
      action: "driver.phone.registrationClosed",
      actor_role: "logistics",
      details: { driver_id: id, reason: "canceled" },
    });
    const lines = (await audits(id)).length;
    ok(await call("DELETE", `/v1/drivers/${id}/phone-registration`));
    expect(await audits(id)).toHaveLength(lines);
  });

  it("LIV-01: closing an access cancels its open registration", async () => {
    const { id, phone } = await newDriver();
    await call("POST", `/v1/drivers/${id}/phone-registration`, { phone });
    expect(ok(await close(id)).phone_registration_until).toBeNull();
    expect((await audits(id)).at(-1)!.details).toEqual({
      phone_removed: false,
      registration_canceled: true,
      vehicle_id: null,
    });
    expect(ok(await reopen(id)).phone_registration_until).toBeNull();
  });

  it("RV-21: the new definers are for the app login only; the two that work out a refusal are internal", async () => {
    const rows = (
      await h.q(
        `select p.proname, has_function_privilege('fastgo_app', p.oid, 'execute') as app,
                has_function_privilege('fastgo_worker', p.oid, 'execute') as worker,
                has_function_privilege('fastgo_readonly', p.oid, 'execute') as ro
           from pg_proc p where p.proname = any($1) order by 1`,
        [
          [
            "cancel_driver_registration",
            "close_driver",
            "driver_access_check",
            "driver_cash_open",
            "driver_work_open",
            "rename_driver",
            "reopen_driver",
          ],
        ],
      )
    ).rows;
    expect(rows).toEqual([
      { proname: "cancel_driver_registration", app: true, worker: false, ro: false },
      { proname: "close_driver", app: true, worker: false, ro: false },
      { proname: "driver_access_check", app: true, worker: false, ro: false },
      { proname: "driver_cash_open", app: false, worker: false, ro: false },
      { proname: "driver_work_open", app: false, worker: false, ro: false },
      { proname: "rename_driver", app: true, worker: false, ro: false },
      { proname: "reopen_driver", app: true, worker: false, ro: false },
    ]);
  });
});

import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { stagingEnrol, startTestDb, type TestDb } from "./harness.ts";

// GH-205 DA1 (0022): the driver's phones, availability and the definers, in the database. The HTTP side is in driver-signin.int.test.ts.
// RV-21: the app writes neither table. RV-19: the stored role decides. RV-23: every CHECK with its NULL case.

let db: TestDb;
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);
const rows = async (text: string, values: unknown[] = []) =>
  (await q(text, values)).rows as Record<string, any>[]; // eslint-disable-line @typescript-eslint/no-explicit-any

beforeAll(async () => {
  db = await startTestDb();
  await stagingEnrol(db.superClient);
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

type Caller = { user: string; role: string };
async function as(who: Caller, text: string, values: unknown[] = []) {
  const c = new pg.Client({ connectionString: db.url("fastgo_app") });
  await c.connect();
  try {
    await c.query("begin");
    await c.query(
      "select set_config('app.user_id', $1, true), set_config('app.company_id', '', true), set_config('app.role', $2, true)",
      [who.user, who.role],
    );
    const r = await c.query(text, values);
    await c.query("commit");
    return r.rows as Record<string, any>[]; // eslint-disable-line @typescript-eslint/no-explicit-any
  } catch (e) {
    await c.query("rollback").catch(() => undefined);
    throw e;
  } finally {
    await c.end();
  }
}
const code = (p: Promise<unknown>) =>
  p.then(
    () => "ok",
    (e: { code?: string }) => e.code,
  );

let seq = 0;
async function account(role: string, fullName: string | null = "Mohamed Ali Ben Salah") {
  seq += 1;
  const kind = role === "individual" ? "customer" : "staff";
  return (
    await rows(
      `insert into core.accounts (kind, role, full_name, phone_e164) values ($1, $2, $3, $4) returning id`,
      [kind, role, fullName, `+2162055${String(1000 + seq)}`],
    )
  )[0]!.id as string;
}
/** A device hash of the right shape (43 base64url characters, an HMAC-SHA256). */
const hashOf = (n: number) => `h${String(n).padStart(42, "0")}`;
const enrol = (driver: string, hash = hashOf(++seq), label: string | null = "Samsung A14") =>
  rows("select core.driver_enrol($1, $2, 'argon2-hash-of-pin', $3) as id", [
    driver,
    hash,
    label,
  ]).then((r) => ({ id: r[0]!.id as string, hash }));

describe("GH-205 RV-21: the app login reads, never writes; the hashes stay hidden", () => {
  it("INSERT, UPDATE (removed_at, driver_id, pin_hash) and DELETE on driver_devices, any write on driver_duty: 42501; nothing changed", async () => {
    const driver = await account("driver");
    const dev = await enrol(driver);
    const before = await rows("select * from core.driver_devices where id = $1", [dev.id]);
    const me = { user: driver, role: "driver" };
    for (const sql of [
      `insert into core.driver_devices (driver_id, device_hash, pin_hash) values ('${driver}', '${hashOf(9001)}', 'x')`,
      `update core.driver_devices set removed_at = now() where id = '${dev.id}'`,
      `update core.driver_devices set pin_hash = 'x' where id = '${dev.id}'`,
      `delete from core.driver_devices where id = '${dev.id}'`,
      `insert into core.driver_duty (driver_id, on_duty, since) values ('${driver}', true, now())`,
    ])
      expect([sql.slice(0, 45), await code(as(me, sql))]).toEqual([sql.slice(0, 45), "42501"]);
    expect(await rows("select * from core.driver_devices where id = $1", [dev.id])).toEqual(before);
  });

  it("the app cannot read device_hash or pin_hash, even its own (42501); the other columns it can", async () => {
    const driver = await account("driver");
    await enrol(driver);
    const me = { user: driver, role: "driver" };
    expect(await code(as(me, "select device_hash from core.driver_devices"))).toBe("42501");
    expect(await code(as(me, "select pin_hash from core.driver_devices"))).toBe("42501");
    expect(await as(me, "select label from core.driver_devices")).toEqual([
      { label: "Samsung A14" },
    ]);
  });
});

describe("GH-205 DR19 DR20: who reads which phone (RLS on the stored role of the request)", () => {
  it("a driver: own active phones only; another driver: none of them; logistics and admin: all; agent: none; a removed phone: nobody", async () => {
    const a = await account("driver");
    const b = await account("driver");
    const devA = await enrol(a);
    const devB = await enrol(b);
    const ids = (who: Caller) =>
      as(who, "select id from core.driver_devices where id = any($1::uuid[]) order by id", [
        [devA.id, devB.id],
      ]).then((r) => r.map((x) => x.id));
    expect(await ids({ user: a, role: "driver" })).toEqual([devA.id]);
    expect(await ids({ user: b, role: "driver" })).toEqual([devB.id]);
    for (const role of ["logistics", "admin"])
      expect(await ids({ user: await account(role), role })).toEqual([devA.id, devB.id].sort());
    expect(await ids({ user: await account("agent"), role: "agent" })).toEqual([]);
    // the request's role must match: a driver id with a staff role GUC set by nobody else still needs the role
    expect(await ids({ user: a, role: "individual" })).toEqual([]);
    await q("update core.driver_devices set removed_at = now() where id = $1", [devA.id]);
    expect(await ids({ user: a, role: "driver" })).toEqual([]);
    expect(await ids({ user: await account("admin"), role: "admin" })).toEqual([devB.id]);
  });
});

describe("GH-205 RV-23: the CHECKs, the trigger and the one-active-phone rule", () => {
  it("hash shape, label, last seen and removed before enrolment, duty without start: each refused; their NULL cases accepted", async () => {
    const driver = await account("driver");
    const ins = (hash: string, label: string | null, extra = "") =>
      q(
        `insert into core.driver_devices (driver_id, device_hash, pin_hash, label${extra ? ", " + extra.split("=")[0] : ""})
         values ($1, $2, 'x', $3${extra ? ", " + extra.split("=")[1] : ""})`,
        [driver, hash, label],
      );
    for (const [hash, label, extra, constraint] of [
      ["short", null, "", "driver_devices_hash_shape"],
      [hashOf(7001), " padded ", "", "driver_devices_label"],
      [hashOf(7002), "", "", "driver_devices_label"],
      [hashOf(7003), "x".repeat(81), "", "driver_devices_label"],
      [hashOf(7004), null, "last_seen_at=now() - interval '1 day'", "driver_devices_seen_after"],
      [hashOf(7005), null, "removed_at=now() - interval '1 day'", "driver_devices_removed_after"],
    ] as const)
      await expect(ins(hash, label, extra), constraint).rejects.toMatchObject({
        code: "23514",
        constraint,
      });
    await expect(
      q("insert into core.driver_duty (driver_id, on_duty, since) values ($1, true, null)", [
        driver,
      ]),
    ).rejects.toMatchObject({ code: "23514", constraint: "driver_duty_since" });
    // NULL cases: no label, never seen, not removed, off duty with no start
    await ins(hashOf(7006), null);
    await q("insert into core.driver_duty (driver_id, on_duty, since) values ($1, false, null)", [
      driver,
    ]);
  });

  it("a phone belongs to a driver account (trigger on the stored role); one active phone per driver, a new one after removing it", async () => {
    const customer = await account("individual");
    await expect(
      q("insert into core.driver_devices (driver_id, device_hash, pin_hash) values ($1, $2, 'x')", [
        customer,
        hashOf(7101),
      ]),
    ).rejects.toMatchObject({ code: "23514" });
    const driver = await account("driver");
    const first = await enrol(driver);
    await expect(enrol(driver)).rejects.toMatchObject({ code: "23505" });
    await expect(
      q("insert into core.driver_devices (driver_id, device_hash, pin_hash) values ($1, $2, 'x')", [
        driver,
        hashOf(7102),
      ]),
    ).rejects.toMatchObject({ code: "23505", constraint: "driver_devices_one_active" });
    await q("update core.driver_devices set removed_at = now() where id = $1", [first.id]);
    expect((await enrol(driver)).id).not.toBe(first.id);
  });
});

describe("GH-205: first_name is generated from full_name (Ala, plan OK)", () => {
  it("the first word; NULL for no or a blank name; it follows full_name and the close (R105) empties it", async () => {
    const id = await account("driver", "  Mohamed Ali  Ben Salah ");
    const first = async () =>
      (await rows("select first_name from core.accounts where id = $1", [id]))[0]!.first_name;
    expect(await first()).toBe("Mohamed");
    await q("update core.accounts set full_name = 'Sami' where id = $1", [id]);
    expect(await first()).toBe("Sami");
    await q("update core.accounts set full_name = '   ' where id = $1", [id]);
    expect(await first()).toBeNull();
    await q("update core.accounts set full_name = null where id = $1", [id]);
    expect(await first()).toBeNull();
    await expect(
      q("update core.accounts set first_name = 'X' where id = $1", [id]),
    ).rejects.toMatchObject({ code: "428C9" });
  });
});

describe("GH-205: the definers", () => {
  it("owners, SECURITY DEFINER, pinned search_path; EXECUTE: the app on seven, the migrator alone on enrol, never PUBLIC, worker or readonly", async () => {
    const fns = await rows(
      `select p.proname as f, pg_get_userbyid(p.proowner) as owner, p.prosecdef, p.proconfig,
              has_function_privilege('fastgo_app', p.oid, 'execute') as app,
              has_function_privilege('fastgo_migrator', p.oid, 'execute') as migrator,
              has_function_privilege('fastgo_worker', p.oid, 'execute') as worker,
              has_function_privilege('fastgo_readonly', p.oid, 'execute') as ro,
              coalesce((select bool_or(a.grantee = 0) from aclexplode(p.proacl) a), false) as public
         from pg_proc p where p.pronamespace = 'core'::regnamespace
          and p.proname in ('driver_device_hint', 'driver_sign_in_row', 'driver_device_active', 'driver_me',
                            'remove_driver_device', 'touch_driver_device', 'driver_enrol', 'driver_create_account', 'set_driver_duty',
                            'driver_missions', 'accept_mission', 'refuse_mission', 'mission_arrived',
                            'driver_devices_driver_check', 'driver_duty_track', 'record_positions', 'driver_pin_hash',
                            'change_driver_pin') order by 1`,
    );
    const pinned = {
      prosecdef: true,
      proconfig: ["search_path=pg_catalog, core, pg_temp"],
      worker: false,
      ro: false,
      public: false,
    };
    const reader = { owner: "fastgo_public_reader", ...pinned, app: true };
    const writer = { owner: "fastgo_driver_writer", ...pinned, app: true };
    expect(fns.map(({ migrator: _m, ...f }) => f)).toEqual([
      { f: "accept_mission", ...writer },
      { f: "change_driver_pin", ...writer },
      { f: "driver_create_account", ...writer, app: false },
      { f: "driver_device_active", ...reader },
      { f: "driver_device_hint", ...reader },
      { f: "driver_devices_driver_check", ...writer, app: false },
      { f: "driver_duty_track", ...writer, app: false },
      { f: "driver_enrol", ...writer, app: false },
      { f: "driver_enrol", ...writer, app: false }, // GH-293 (0046): the form with a platform
      { f: "driver_me", ...reader },
      { f: "driver_missions", ...writer },
      { f: "driver_pin_hash", ...reader },
      { f: "driver_sign_in_row", ...reader },
      { f: "mission_arrived", ...writer },
      { f: "record_positions", ...writer },
      { f: "refuse_mission", ...writer },
      { f: "remove_driver_device", ...writer },
      { f: "set_driver_duty", ...writer },
      { f: "touch_driver_device", ...writer },
    ]);
    expect(fns.filter((f) => f.migrator).map((f) => f.f)).toEqual([
      "driver_create_account",
      "driver_enrol",
      "driver_enrol",
    ]);
  });

  it("driver_create_account (staging): a driver account, audited; a blank name or a bad phone refused", async () => {
    const id = (
      await rows("select core.driver_create_account(' Sami Trabelsi ', '+21698000111') as id")
    )[0]!.id as string;
    expect(
      await rows(
        "select kind, role, full_name, first_name, status from core.accounts where id = $1",
        [id],
      ),
    ).toEqual([
      {
        kind: "staff",
        role: "driver",
        full_name: "Sami Trabelsi",
        first_name: "Sami",
        status: "active",
      },
    ]);
    expect(
      await rows("select action from gestion.audit_events where entity_id = $1", [id]),
    ).toEqual([{ action: "driver.account.created" }]);
    await expect(
      q("select core.driver_create_account('  ', '+21698000112')"),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(q("select core.driver_create_account('Ali', '98000113')")).rejects.toMatchObject({
      code: "23514",
    });
    await expect(
      q("select core.driver_create_account('Ali', '+21698000111')"),
    ).rejects.toMatchObject({ code: "23505" });
  });

  it("hint and sign-in row: the device's driver for an active driver; unknown, removed, closed account or non-driver: no row", async () => {
    const driver = await account("driver");
    const dev = await enrol(driver);
    const hint = (h: string) =>
      as({ user: "", role: "" }, "select * from core.driver_device_hint($1)", [h]);
    const signIn = (h: string) =>
      as(
        { user: "", role: "" },
        "select device_id, driver_id, first_name, on_duty, pin_hash from core.driver_sign_in_row($1)",
        [h],
      );
    expect(await hint(dev.hash)).toEqual([
      { device_id: dev.id, driver_id: driver, first_name: "Mohamed" },
    ]);
    expect(await signIn(dev.hash)).toEqual([
      {
        device_id: dev.id,
        driver_id: driver,
        first_name: "Mohamed",
        on_duty: false,
        pin_hash: "argon2-hash-of-pin",
      },
    ]);
    expect(await hint(hashOf(99999))).toEqual([]);
    await q("update core.driver_devices set removed_at = now() where id = $1", [dev.id]);
    expect([await hint(dev.hash), await signIn(dev.hash)]).toEqual([[], []]);
    const closed = await account("driver");
    const devC = await enrol(closed);
    await q(
      "update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null where id = $1",
      [closed],
    );
    expect([await hint(devC.hash), await signIn(devC.hash)]).toEqual([[], []]);
    // a device row whose account stopped being a driver (role changed by an admin): no row either
    const moved = await account("driver");
    const devM = await enrol(moved);
    await q("update core.accounts set role = 'agent' where id = $1", [moved]);
    expect(await hint(devM.hash)).toEqual([]);
  });

  it("driver_me answers only the caller's own row", async () => {
    const a = await account("driver");
    const b = await account("driver");
    const me = (who: string, id: string) =>
      as({ user: who, role: "driver" }, "select * from core.driver_me($1)", [id]);
    expect(await me(a, a)).toEqual([
      { first_name: "Mohamed", on_duty: false, manager_phone: null, pin_changed_at: null },
    ]);
    expect(await me(a, b)).toEqual([]);
  });

  it("remove_driver_device: a driver their own (then alreadyRemoved), not another's (404 even once removed); logistics/admin any; agent and a closed staff account 42501", async () => {
    const a = await account("driver");
    const b = await account("driver");
    const devA = await enrol(a);
    const devB = await enrol(b);
    const remove = (who: Caller, id: string) =>
      as(who, "select core.remove_driver_device($1, now()) as r", [id]).then(
        (r) => r[0]!.r as string,
      );
    const before = await rows("select removed_at from core.driver_devices where id = $1", [
      devB.id,
    ]);
    expect(await code(remove({ user: a, role: "driver" }, devB.id))).toBe("P0002");
    expect(
      await rows("select removed_at from core.driver_devices where id = $1", [devB.id]),
    ).toEqual(before);
    expect(await remove({ user: a, role: "driver" }, devA.id)).toBe("removed");
    expect(await remove({ user: a, role: "driver" }, devA.id)).toBe("alreadyRemoved");
    expect(await code(remove({ user: b, role: "driver" }, devA.id))).toBe("P0002");
    expect(await code(remove({ user: a, role: "driver" }, randomUUID()))).toBe("P0002");
    const agent = await account("agent");
    expect(await code(remove({ user: agent, role: "agent" }, devB.id))).toBe("42501");
    const log = await account("logistics");
    await q(
      "update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null where id = $1",
      [log],
    );
    expect(await code(remove({ user: log, role: "logistics" }, devB.id))).toBe("42501");
    for (const role of ["logistics", "admin"]) {
      const c = await account("driver");
      const d = await enrol(c);
      const staff = await account(role);
      expect(await remove({ user: staff, role }, d.id)).toBe("removed");
      // DR20: the removal is audited with its author; the replay writes no second row
      expect(await remove({ user: staff, role }, d.id)).toBe("alreadyRemoved");
      expect(
        await rows(
          "select actor_id, actor_role, action, details from gestion.audit_events where entity = 'driver_device' and entity_id = $1 order by at",
          [d.id],
        ),
      ).toEqual([
        {
          actor_id: null,
          actor_role: null,
          action: "driver.device.enrolled",
          details: { driver_id: c, via: "operator" },
        },
        {
          actor_id: staff,
          actor_role: role,
          action: "driver.device.removed",
          details: { driver_id: c },
        },
      ]);
    }
  });

  it("touch: last_seen_at at most once a minute, never on a removed phone or for another driver", async () => {
    const a = await account("driver");
    const dev = await enrol(a);
    const at = (s: number) => new Date(Date.now() + s * 1000).toISOString();
    const seen = async () =>
      (await rows("select last_seen_at from core.driver_devices where id = $1", [dev.id]))[0]!
        .last_seen_at as Date | null;
    const touch = (driver: string, when: string) =>
      as({ user: "", role: "" }, "select core.touch_driver_device($1, $2, $3)", [
        dev.id,
        driver,
        when,
      ]);
    await touch(await account("driver"), at(10));
    expect(await seen()).toBeNull();
    await touch(a, at(10));
    const first = await seen();
    expect(first).not.toBeNull();
    await touch(a, at(40));
    expect(await seen()).toEqual(first);
    await touch(a, at(80));
    expect((await seen())!.getTime()).toBeGreaterThan(first!.getTime());
    await q("update core.driver_devices set removed_at = now() + interval '1 hour' where id = $1", [
      dev.id,
    ]);
    const removedSeen = await seen();
    await touch(a, at(500));
    expect(await seen()).toEqual(removedSeen);
    expect(
      await as({ user: "", role: "" }, "select core.driver_device_active($1, $2) as ok", [
        dev.id,
        a,
      ]),
    ).toEqual([{ ok: false }]);
  });

  it("staging only (supervisor on #205): without the database switch both enrol definers refuse (42501), even when a session sets it", async () => {
    const d = await account("driver");
    await stagingEnrol(db.superClient, false);
    try {
      await expect(enrol(d)).rejects.toMatchObject({ code: "42501" });
      await expect(
        q("select core.driver_create_account('Ali Test', '+21698000444')"),
      ).rejects.toMatchObject({ code: "42501" });
      // a session-level SET does not count: only the database setting does
      await q("set fastgo.staging_enrol = on");
      await expect(enrol(d)).rejects.toMatchObject({ code: "42501" });
      await q("reset fastgo.staging_enrol");
      expect(
        (
          await rows("select count(*)::int as n from core.driver_devices where driver_id = $1", [d])
        )[0]!.n,
      ).toBe(0);
    } finally {
      await stagingEnrol(db.superClient);
    }
    expect((await enrol(d)).id).toBeTruthy();
  });

  it("enrol refuses a non-driver, a closed driver, and a second active phone (one per driver, #189)", async () => {
    const agent = await account("agent");
    await expect(enrol(agent)).rejects.toMatchObject({ code: "23514" });
    const closed = await account("driver");
    await q(
      "update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null where id = $1",
      [closed],
    );
    await expect(enrol(closed)).rejects.toMatchObject({ code: "23514" });
    const d = await account("driver");
    await enrol(d);
    await expect(enrol(d)).rejects.toMatchObject({ code: "23505" });
  });
});

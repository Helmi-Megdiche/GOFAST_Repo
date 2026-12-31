/* eslint-disable @typescript-eslint/no-explicit-any -- the answers are read as plain JSON */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runStaffAlerts } from "../alerts/staff-alerts.ts";
import { Db, pgCode } from "../db/index.ts";
import { type Env, type Res, ORIGIN, startDelivery } from "./driver-delivery-setup.ts";

// RA7 (BO-01, R210, R303, R403, R404, R407): the kept list of the alerts of staff, its handling and its worker pass. Fake data.

const MIN = 60_000;
const HOUR = 60 * MIN;
const ROLES = [
  "agent",
  "operations",
  "logistics",
  "customer_service",
  "accountant",
  "cashier",
  "management",
  "admin",
] as const;
/** One row per kind: the rule, the only role that reads it. */
const KINDS = [
  ["missionRefusals", "R303", "logistics"],
  ["ceilingWarn", "R701", "logistics"],
  ["cashCeiling", "R304", "logistics"],
  ["cashNotRemitted", "R304", "logistics"],
  ["cashGap", "R703", "accountant"],
  ["cashCollectionGap", "R703", "accountant"],
  ["cashEscalated", "R704", "management"],
  ["proofFar", "R403", "agent"],
  ["proofCodeRepeated", "R401", "agent"],
  ["proofRejected", "R402", "agent"],
  ["proofTampered", "R404", "operations"],
  ["proofStateChanged", "R407", "agent"],
  ["proofMissing", "R407", "agent"],
  ["driverAlertsRepeated", "R404", "operations"],
  ["ttnDown", "R604", "accountant"],
  ["ttnRejected", "R604", "accountant"],
  ["ttnCreditNoteRejected", "R604", "accountant"],
  ["ttnDuplicate", "R604", "accountant"],
  ["ttnLookupRefused", "R604", "accountant"],
  ["confirmationWaiting", "R210", "agent"],
  ["attemptsExhausted", "R501", "agent"],
  ["agentValidationRequested", "R401", "agent"],
  ["weightPriceWaiting", "R208", "agent"],
  ["noDriverFound", "R303", "logistics"],
  ["claimAnswerLate", "R804", "customer_service"],
  ["driverUnavailable", "R302", "logistics"],
  ["parcelsToRecover", "R407", "logistics"],
  ["pickupToCheck", "R407", "logistics"],
  ["emailsHeld", "R904", "operations"],
  ["smsHeld", "R904", "operations"],
  ["accountCodesHeld", "R904", "operations"],
  ["vehiclePaperEnding", "R302", "logistics"],
] as const;

let env: Env;
let worker: Db;
let app_: Db;
const appDb = () => app_;
beforeAll(async () => {
  env = await startDelivery();
  worker = new Db(env.url("fastgo_worker"), 2);
  app_ = new Db(env.url("fastgo_app"), 2);
}, 240_000);
afterAll(async () => {
  await worker?.close().catch(() => undefined);
  await app_?.close().catch(() => undefined);
  await env?.stop();
});
beforeEach(async () => {
  await env.q("delete from gestion.staff_alerts");
});

type S = { id: string; cookie: string };
const alert = async (
  o: {
    kind?: string;
    rule?: string;
    role?: string;
    entity?: string;
    entityId?: string | null;
    driver?: string | null;
    at?: string;
    key?: string;
  } = {},
): Promise<string> =>
  (
    await env.one(
      `insert into gestion.staff_alerts (kind, rule, recipient_role, driver_id, entity, entity_id, dedupe_key, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
      [
        o.kind ?? "proofFar",
        o.rule ?? "R403",
        o.role ?? "agent",
        o.driver ?? null,
        o.entity ?? "ttn",
        o.entityId ?? null,
        o.key ?? randomUUID(),
        o.at ?? "2026-12-01T08:00:00Z",
      ],
    )
  ).id as string;
const get = async (s: S, query = ""): Promise<any> => {
  const res = await env.staffGet(s, `/v1/alerts${query}`);
  expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
  return res.json();
};
const idsOf = (page: any): string[] => page.items.map((i: any) => i.id);
const patch = (s: { cookie: string } | undefined, id: string, body: unknown): Promise<Res> =>
  env.app.inject({
    method: "PATCH",
    url: `/v1/alerts/${id}`,
    remoteAddress: "10.47.0.1",
    payload: body as object,
    headers: { origin: ORIGIN, ...(s ? { cookie: `session=${s.cookie}` } : {}) },
  }) as unknown as Promise<Res>;
const row = (id: string) =>
  env.one("select handled_at, handled_by from gestion.staff_alerts where id = $1", [id]);
const updates = async (id: string) =>
  (
    await env.q(
      `select payload from core.outbox where topic = 'live' and payload->>'name' = 'alert.updated'
         and payload->'data'->>'alert_id' = $1 order by created_at, id`,
      [id],
    )
  ).rows.map((r: any) => r.payload);
const pass = (at: number | Date) => runStaffAlerts(worker, () => new Date(at));
/** The alert is closed by the server: handled, with nobody behind it. */
const closedAt = async (id: string, at: number) =>
  expect(await row(id)).toEqual({ handled_at: new Date(at), handled_by: null });
const stillOpen = async (id: string) =>
  expect(await row(id)).toEqual({ handled_at: null, handled_by: null });

describe("RA7 BO-01: who reads the list", () => {
  let seeded: Map<string, string[]>;
  const seed = async () => {
    seeded = new Map();
    for (const [kind, rule, role] of KINDS)
      seeded.set(role, [...(seeded.get(role) ?? []), await alert({ kind, rule, role })]);
  };

  it.each(ROLES)("RA7 BO-01: %s sees exactly the alerts for its role", async (role) => {
    await seed();
    const page = await get(await env.staff(role), "?limit=100");
    const mine = seeded.get(role) ?? [];
    expect(idsOf(page).sort()).toEqual([...mine].sort());
    expect(page.open_count).toBe(mine.length);
    expect(page.next_cursor).toBeNull();
    if (["admin", "cashier"].includes(role)) expect(mine).toEqual([]);
    expect(page.items.every((i: any) => i.recipient_role === role)).toBe(true);
  });

  it("RA7 BO-01: a customer, a merchant and a driver get 403, no session 401, on both routes", async () => {
    const id = await alert();
    const owner = await env.one(
      "insert into core.accounts (kind, role, full_name) values ('customer', 'individual', 'Client Test') returning id",
    );
    const company = await env.one(
      "insert into core.companies (legal_name) values ('Boutique Alertes') returning id",
    );
    const member = await env.one(
      "insert into core.accounts (kind, role, full_name) values ('merchant', 'merchant', 'Membre Test') returning id",
    );
    await env.q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
      [company.id, member.id],
    );
    for (const s of [await env.session(owner.id), await env.session(member.id, false)]) {
      expect((await env.staffGet(s, "/v1/alerts")).statusCode).toBe(403);
      expect((await patch(s, id, { handled: true })).statusCode).toBe(403);
    }
    // a driver: the route takes no bearer (401); a session of the account is refused by its role
    const driver = await env.driver();
    const bearer = await env.app.inject({
      method: "GET",
      url: "/v1/alerts",
      remoteAddress: "127.0.0.1",
      headers: { authorization: `Bearer ${driver.bearer}` },
    });
    expect(bearer.statusCode).toBe(401);
    const session = await env.session(driver.id, true, { deviceId: driver.device, bearer: false });
    expect((await env.staffGet(session, "/v1/alerts")).statusCode).toBe(403);
    expect((await patch(session, id, { handled: true })).statusCode).toBe(403);
    expect((await env.app.inject({ method: "GET", url: "/v1/alerts" })).statusCode).toBe(401);
    expect((await patch(undefined, id, { handled: true })).statusCode).toBe(401);
    await stillOpen(id);
  });

  it("RA7 BO-01: an alert carries the order number, the driver and the handler, also for the accountant and Direction", async () => {
    const d = await env.driver();
    const m = await env.delivery(d.id, { n: 1 });
    const tracking = (
      await env.one("select tracking_number from core.orders where id = $1", [m.order])
    ).tracking_number;
    for (const role of ["accountant", "management"]) {
      const byOrder = await alert({
        kind: "ttnRejected",
        rule: "R604",
        role,
        entity: "order",
        entityId: m.order,
        driver: d.id,
        at: "2026-12-02T08:00:00.123456Z",
      });
      const byParcel = await alert({ role, entity: "parcel", entityId: m.parcels[0]! });
      const odd = await alert({
        role,
        entity: "order",
        entityId: "not-a-uuid",
        at: "2026-11-01T08:00:00Z",
      });
      const s = await env.staff(role);
      expect((await patch(s, byParcel, { handled: true })).statusCode).toBe(200);
      const page = await get(s);
      expect(page.items.find((i: any) => i.id === byOrder)).toEqual({
        id: byOrder,
        kind: "ttnRejected",
        rule: "R604",
        recipient_role: role,
        driver: { id: d.id, name: "Karim Ben Salah" },
        order_id: m.order,
        tracking_number: tracking,
        document_number: null,
        ticket_ref: null,
        vehicle_paper: null,
        created_at: "2026-12-02T08:00:00.123Z",
        state: "open",
        handled_at: null,
        handled_by: null,
      });
      expect(page.items.find((i: any) => i.id === byParcel)).toMatchObject({
        order_id: m.order,
        tracking_number: tracking,
        driver: null,
        state: "handled",
        handled_by: { id: s.id, name: "Test" },
      });
      expect(page.items.find((i: any) => i.id === odd)).toMatchObject({
        order_id: null,
        tracking_number: null,
      });
      await env.q("delete from gestion.staff_alerts");
    }
  });
});

describe("RA7 BO-01: the page", () => {
  it("RA7 BO-01: newest first, the filters narrow the items and never open_count", async () => {
    const s = await env.staff("agent");
    const old = await alert({ at: "2026-12-01T08:00:00Z" });
    const mid = await alert({
      kind: "confirmationWaiting",
      rule: "R210",
      at: "2026-12-02T08:00:00Z",
    });
    const last = await alert({ at: "2026-12-03T08:00:00Z" });
    expect((await patch(s, mid, { handled: true })).statusCode).toBe(200);
    expect(idsOf(await get(s))).toEqual([last, mid, old]);
    for (const [query, want] of [
      ["?state=open", [last, old]],
      ["?state=handled", [mid]],
      ["?kind=confirmationWaiting", [mid]],
      ["?kind=proofFar&state=handled", []],
    ] as const) {
      const page = await get(s, query);
      expect(idsOf(page), query).toEqual(want);
      expect(page.open_count, query).toBe(2);
    }
  });

  it("RA7 BO-01: the cursor walks equal times without a repeat or a hole, to the microsecond", async () => {
    const s = await env.staff("agent");
    const same = "2026-12-01T08:00:00.000500Z";
    const all = [
      await alert({ at: same }),
      await alert({ at: same }),
      await alert({ at: same }),
      await alert({ at: "2026-12-01T08:00:00.000400Z" }),
      await alert({ at: "2026-12-01T08:00:00.000600Z" }),
    ];
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: any = await get(s, `?limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      seen.push(...idsOf(page));
      cursor = page.next_cursor;
      expect(seen.length).toBeLessThanOrEqual(all.length);
    } while (cursor);
    expect(seen).toEqual(idsOf(await get(s)));
    expect([...seen].sort()).toEqual([...all].sort());
  });

  it("RA7 BO-01: a cursor that is no alert of the role is 400", async () => {
    const s = await env.staff("agent");
    const other = await alert({ role: "logistics" });
    for (const raw of ["nonsense", randomUUID(), other]) {
      const res = await env.staffGet(
        s,
        `/v1/alerts?cursor=${Buffer.from(raw).toString("base64url")}`,
      );
      expect(res.statusCode, raw).toBe(400);
      expect(res.json().error.fields[0].name).toBe("cursor");
    }
  });
});

describe("RA7 BO-01: handling an alert", () => {
  it("RA7 BO-01: handled once; a replay and a colleague keep the first person and time and write nothing", async () => {
    const [first, second] = [await env.staff("agent"), await env.staff("agent")];
    const id = await alert();
    const at = env.clock.now;
    const res = await patch(first, id, { handled: true });
    expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
    const body = {
      id,
      state: "handled",
      handled_at: new Date(at).toISOString(),
      handled_by: { id: first.id, name: "Test" },
    };
    expect(res.json()).toMatchObject(body);
    env.clock.now += MIN;
    for (const s of [first, second]) {
      const again = await patch(s, id, { handled: true });
      expect(again.statusCode).toBe(200);
      expect(again.json()).toMatchObject(body);
    }
    expect(await row(id)).toEqual({ handled_at: new Date(at), handled_by: first.id });
    expect(await updates(id)).toEqual([
      {
        name: "alert.updated",
        data: { alert_id: id, state: "handled", recipient_role: "agent" },
        audience: { roles: ["agent"] },
      },
    ]);
  });

  it("RA7 BO-01: opening it again clears the person and the time; opening an open one writes nothing", async () => {
    const s = await env.staff("agent");
    const id = await alert();
    expect((await patch(s, id, { handled: false })).json()).toMatchObject({ state: "open" });
    expect(await updates(id)).toEqual([]);
    await patch(s, id, { handled: true });
    const res = await patch(s, id, { handled: false });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ state: "open", handled_at: null, handled_by: null });
    await stillOpen(id);
    expect((await updates(id)).map((u: any) => u.data.state)).toEqual(["handled", "open"]);
  });

  it("RA7 BO-01: an alert of another role and an unknown id are 404, and nothing is written", async () => {
    const s = await env.staff("agent");
    const other = await alert({ kind: "missionRefusals", rule: "R303", role: "logistics" });
    for (const id of [other, randomUUID()]) {
      for (const handled of [true, false])
        expect((await patch(s, id, { handled })).statusCode).toBe(404);
    }
    await stillOpen(other);
    expect(await updates(other)).toEqual([]);
  });

  it("RA7 BO-01: an alert the server closed cannot be opened again (409 handled settled); marking it stays a replay", async () => {
    const s = await env.staff("agent");
    const id = await alert();
    await env.q("update gestion.staff_alerts set handled_at = $2 where id = $1", [
      id,
      "2026-12-02T08:00:00Z",
    ]);
    const res = await patch(s, id, { handled: false });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({
      code: "STATE_CONFLICT",
      fields: [{ name: "handled", reason: "settled" }],
    });
    expect((await patch(s, id, { handled: true })).json()).toMatchObject({
      state: "handled",
      handled_at: "2026-12-02T08:00:00.000Z",
      handled_by: null,
    });
    await closedAt(id, Date.parse("2026-12-02T08:00:00Z"));
  });

  it("RA7 BO-01: two people at once: the first wins and both get 200", async () => {
    const [a, b] = [await env.staff("agent"), await env.staff("agent")];
    const id = await alert();
    // The row is held, so both calls are under way together before either can write.
    const holder = new pg.Client({ connectionString: env.url("postgres") });
    await holder.connect();
    try {
      await holder.query("begin");
      await holder.query("select 1 from gestion.staff_alerts where id = $1 for update", [id]);
      const calls = [patch(a, id, { handled: true }), patch(b, id, { handled: true })];
      for (let i = 0; i < 200; i++) {
        const waiting = await env.one(
          "select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock'",
        );
        if (waiting.n >= 2) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      await holder.query("commit");
      const answers = await Promise.all(calls);
      expect(answers.map((r) => r.statusCode)).toEqual([200, 200]);
      const winner = (await row(id)).handled_by;
      expect([a.id, b.id]).toContain(winner);
      expect(answers.map((r) => r.json().handled_by.id)).toEqual([winner, winner]);
      expect(await updates(id)).toHaveLength(1);
    } finally {
      await holder.end();
    }
  });

  it("RA7 BO-01: the stored account is checked, not only the session (RV-19)", async () => {
    const id = await alert();
    const closed = await env.staff("agent");
    const moved = await env.staff("agent");
    await env.q(
      "update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null where id = $1",
      [closed.id],
    );
    await env.q("update core.accounts set role = 'logistics' where id = $1", [moved.id]);
    for (const s of [closed, moved]) {
      const res = await patch(s, id, { handled: true });
      expect([401, 403, 404]).toContain(res.statusCode);
    }
    await stillOpen(id);
    // the definer itself, with the role the session would claim
    for (const who of [closed, moved])
      await expect(
        appDb().withActor({ userId: who.id, accountId: who.id, role: "agent" }, (tx) =>
          tx.execute(sql`select core.set_staff_alert_handled(${id}::uuid, true, now())`),
        ),
      ).rejects.toSatisfy((e) => pgCode(e) === "42501");
    await stillOpen(id);
  });
});

const missingOf = async (mission: string) =>
  (
    await env.q(
      "select * from gestion.staff_alerts where kind = 'proofMissing' and dedupe_key = $1",
      [`R407:${mission}`],
    )
  ).rows;
const timesOf = async (mission: string) =>
  env.one("select accepted_at, arrived_at from core.missions where id = $1", [mission]);
/** An arrived delivery mission with `n` parcels in transit, their codes known. */
async function arrived(n = 1) {
  const d = await env.driver();
  const m = await env.arrivedWithCodes(d, n);
  for (const p of m.parcels) await env.setCode(p, "4821");
  return { d, ...m, at: (await timesOf(m.mission)).arrived_at.getTime() as number };
}
const deliver = async (d: { bearer: string }, parcel: string) => {
  const res = await env.proof(d, parcel, env.proofBody("4821"));
  expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
};
/** Ends every live delivery mission of the earlier tests, so a pass counts only its own. */
const quiet = () =>
  env.q(
    "update core.missions set end_reason = 'withdrawn' where status in ('accepted', 'arrived') and end_reason is null",
  );

describe("RA7 R407: a proof that never comes", () => {
  beforeEach(async () => {
    await quiet();
  });

  it("RA7 R407: nothing 59 minutes after the arrival, one alert for the agents at 60, once only", async () => {
    const m = await arrived();
    expect(await pass(m.at + 59 * MIN)).toEqual({ alerts: 0, closed: 0 });
    expect(await missingOf(m.mission)).toEqual([]);
    expect(await pass(m.at + 60 * MIN)).toEqual({ alerts: 1, closed: 0 });
    expect(await missingOf(m.mission)).toMatchObject([
      {
        rule: "R407",
        recipient_role: "agent",
        entity: "order",
        entity_id: m.order,
        driver_id: m.d.id,
        details: { parcels: 1 },
        created_at: new Date(m.at + 60 * MIN),
        handled_at: null,
      },
    ]);
    expect(await pass(m.at + 61 * MIN)).toEqual({ alerts: 0, closed: 0 });
    await env.q("update gestion.staff_alerts set handled_at = now()");
    expect(await pass(m.at + 2 * HOUR)).toEqual({ alerts: 0, closed: 0 });
    expect(await missingOf(m.mission)).toHaveLength(1);
  });

  it("RA7 R407: one parcel delivered of two counts one; delivered later, the alert is closed", async () => {
    const m = await arrived(2);
    await deliver(m.d, m.parcels[0]!);
    expect(await pass(m.at + HOUR)).toEqual({ alerts: 1, closed: 0 });
    const [a] = await missingOf(m.mission);
    expect(a.details).toEqual({ parcels: 1 });
    expect(await pass(m.at + HOUR + MIN)).toEqual({ alerts: 0, closed: 0 });
    await stillOpen(a.id);
    // the proof arrives late
    await deliver(m.d, m.parcels[1]!);
    expect(await pass(m.at + 2 * HOUR)).toEqual({ alerts: 0, closed: 1 });
    await closedAt(a.id, m.at + 2 * HOUR);
    expect((await updates(a.id)).map((u: any) => u.data.state)).toEqual(["handled"]);
  });

  it("RA7 R407: a delivery already proved raises nothing", async () => {
    const m = await arrived();
    await deliver(m.d, m.parcels[0]!);
    expect(await pass(m.at + 24 * HOUR)).toEqual({ alerts: 0, closed: 0 });
    expect(await missingOf(m.mission)).toEqual([]);
  });

  it("RA7 R407: accepted and never arrived, the alert comes when the phone can no longer check a code offline (12 h)", async () => {
    const d = await env.driver();
    const m = await env.delivery(d.id, { n: 2 });
    expect((await env.accept(d, m.mission)).statusCode).toBe(200);
    const at = (await timesOf(m.mission)).accepted_at.getTime() as number;
    expect(await pass(at + 12 * HOUR - MIN)).toEqual({ alerts: 0, closed: 0 });
    expect(await pass(at + 12 * HOUR)).toEqual({ alerts: 1, closed: 0 });
    expect((await missingOf(m.mission))[0].details).toEqual({ parcels: 2 });
  });

  it("RA7 R407: it does not count for R404", async () => {
    const m = await arrived();
    await env.q(
      "update core.pricing_settings set driver_alerts_escalate_count = 2, driver_alerts_window_hours = 24",
    );
    try {
      await pass(m.at + HOUR);
      // the definer writes as the driver (policy driver_writer_insert)
      await env.q("select set_config('app.user_id', $1, false)", [m.d.id]);
      await env.q(
        `select core.driver_proof_alert('proofFar', 'R403', 'agent', $1, 'parcel', $2, '{}'::jsonb, $3, $4)`,
        [m.d.id, m.parcels[0], randomUUID(), new Date(m.at + HOUR + MIN)],
      );
      const kinds = (await env.q("select kind from gestion.staff_alerts order by kind")).rows;
      expect(kinds.map((k: any) => k.kind)).toEqual(["proofFar", "proofMissing"]);
    } finally {
      await env.q(
        "update core.pricing_settings set driver_alerts_escalate_count = null, driver_alerts_window_hours = null",
      );
      await env.q("select set_config('app.user_id', '', false)");
    }
  });

  it("RA7 R407: an order another transaction holds is left to the next pass", async () => {
    const m = await arrived();
    const holder = new pg.Client({ connectionString: env.url("postgres") });
    await holder.connect();
    try {
      await holder.query("begin");
      await holder.query("select 1 from core.orders where id = $1 for no key update", [m.order]);
      expect(await pass(m.at + HOUR)).toEqual({ alerts: 0, closed: 0 });
      await holder.query("commit");
    } finally {
      await holder.end();
    }
    expect(await pass(m.at + HOUR)).toEqual({ alerts: 1, closed: 0 });
  });

  it("RA7 R407: one mission that fails is skipped, the others are alerted", async () => {
    const bad = await arrived();
    const good = await arrived();
    await env.q(`create function public.ra7_boom() returns trigger language plpgsql as $$
      begin if new.driver_id = '${bad.d.id}' then raise exception 'boom'; end if; return new; end $$;
      create trigger ra7_boom before insert on gestion.staff_alerts for each row execute function public.ra7_boom()`);
    try {
      expect(await pass(good.at + HOUR)).toEqual({ alerts: 1, closed: 0, skipped: 1 });
    } finally {
      await env.q("drop trigger ra7_boom on gestion.staff_alerts; drop function public.ra7_boom()");
    }
    expect(await missingOf(good.mission)).toHaveLength(1);
  });
});

describe("RA7 BO-01: the server closes what is settled", () => {
  const T = Date.parse("2027-03-01T08:00:00Z");
  let step = 0;
  const next = () => T + (step += 1) * MIN;
  /** A pass that leaves the alerts open, then one (after `settle`) that closes them. */
  async function closes(ids: string[], settle: () => Promise<unknown>) {
    await pass(next());
    for (const id of ids) await stillOpen(id);
    await settle();
    const at = next();
    await pass(at);
    for (const id of ids) await closedAt(id, at);
  }
  const orderAlert = (kind: string, rule: string, role: string, order: string, key?: string) =>
    alert({ kind, rule, role, entity: "order", entityId: order, at: "2026-12-01T08:00:00Z", key });
  const order = async (o: { n?: number; orderStatus?: string; parcelStatus?: string } = {}) => {
    const d = await env.driver();
    return { d, ...(await env.delivery(d.id, { n: 1, ...o })) };
  };
  const setOrder = (id: string, status: string) =>
    env.q("update core.orders set status = $2 where id = $1", [id, status]);

  it("RA7 BO-01: confirmationWaiting closes when the order is no longer received", async () => {
    const m = await order({ orderStatus: "received", parcelStatus: "to_collect" });
    const id = await orderAlert("confirmationWaiting", "R210", "agent", m.order);
    await closes([id], () => setOrder(m.order, "confirmed"));
  });

  it("RA7 BO-01 R303: missionRefusals of a delivery closes on a delivery mission accepted after the alert", async () => {
    const m = await order({ orderStatus: "picked_up" });
    const id = await orderAlert(
      "missionRefusals",
      "R303",
      "logistics",
      m.order,
      `R303:${m.order}:delivery:0`,
    );
    await closes([id], async () => {
      expect((await env.accept(m.d, m.mission)).statusCode).toBe(200);
    });
  });

  it("RA7 BO-01 R303: missionRefusals of a pickup outlives an acceptance (it is raised once per order) and closes once picked up", async () => {
    const m = await order({ orderStatus: "assigned", parcelStatus: "to_collect" });
    const id = await orderAlert("missionRefusals", "R303", "logistics", m.order, `R303:${m.order}`);
    await env.q(
      `insert into core.missions (order_id, driver_id, kind, status, offered_at, accepted_at, finished_at)
       values ($1, $2, 'pickup', 'finished', '2026-12-01T09:00:00Z', '2026-12-01T09:01:00Z', '2026-12-01T10:00:00Z')`,
      [m.order, m.d.id],
    );
    await pass(next());
    await stillOpen(id);
    // the pickup failed and a retry put the order back: drivers can refuse again, the alert must still be there
    for (const status of ["pickup_failed", "confirmed"]) {
      await setOrder(m.order, status);
      await pass(next());
      await stillOpen(id);
    }
    await closes([id], () => setOrder(m.order, "picked_up"));
  });

  it("RA7 BO-01: missionRefusals closes when the order is in a final state", async () => {
    for (const status of ["delivered", "partially_delivered", "returned", "lost", "canceled"]) {
      const m = await order();
      const id = await orderAlert("missionRefusals", "R303", "logistics", m.order);
      await closes([id], () => setOrder(m.order, status));
    }
  });

  it("RA7 BO-01: agentValidationRequested closes when an agent validates", async () => {
    const m = await arrived();
    const res = await env.app.inject({
      method: "POST",
      url: `/v1/parcels/${m.parcels[0]}/validation-requests`,
      remoteAddress: "127.0.0.1",
      headers: { authorization: `Bearer ${m.d.bearer}` },
    });
    expect(res.statusCode, res.body).toBe(200);
    const a = await env.one(
      "select id from gestion.staff_alerts where kind = 'agentValidationRequested'",
    );
    await closes([a.id], async () => {
      const agent = await env.staff("agent");
      const request = await env.one("select id from core.agent_validations where parcel_id = $1", [
        m.parcels[0],
      ]);
      const done = await env.app.inject({
        method: "POST",
        url: `/v1/parcels/${m.parcels[0]}/delivery-validation`,
        remoteAddress: "10.47.0.2",
        payload: { request_id: request.id },
        headers: {
          cookie: `session=${agent.cookie}`,
          origin: ORIGIN,
          "idempotency-key": randomUUID(),
        },
      });
      expect(done.statusCode, done.body).toBe(200);
    });
  });

  it("RA7 BO-01: attemptsExhausted stays while a parcel waits after its last try, closes on the return or a final order", async () => {
    const exhaust = async (parcel: string) => {
      await env.q(
        "update core.parcels p set attempts = o.delivery_attempts_max, status = 'delivery_failed' from core.orders o where o.id = p.order_id and p.id = $1",
        [parcel],
      );
      return (
        await env.one(
          "select id from gestion.staff_alerts where kind = 'attemptsExhausted' and dedupe_key = $1",
          [`R501:parcel:${parcel}`],
        )
      ).id as string;
    };
    const m = await order({ parcelStatus: "in_transit", orderStatus: "in_transit" });
    const id = await exhaust(m.parcels[0]!);
    await pass(next());
    await env.q("update core.parcels set status = 'at_depot' where id = $1", [m.parcels[0]]);
    await closes([id], () =>
      env.q("update core.parcels set status = 'returning' where id = $1", [m.parcels[0]]),
    );
    const other = await order({ parcelStatus: "in_transit", orderStatus: "in_transit" });
    const second = await exhaust(other.parcels[0]!);
    await closes([second], () => setOrder(other.order, "canceled"));
  });

  it("RA7 BO-01: proofMissing closes when the mission is no longer live", async () => {
    await quiet();
    const m = await arrived();
    await pass(m.at + HOUR);
    const [a] = await missingOf(m.mission);
    await stillOpen(a.id);
    await quiet();
    await pass(m.at + 2 * HOUR);
    await closedAt(a.id, m.at + 2 * HOUR);
  });

  const session = async () => {
    const d = await env.driver();
    const s = await env.one(
      "insert into gestion.cash_sessions (driver_id, status, opened_at) values ($1, 'open', now()) returning id",
      [d.id],
    );
    return s.id as string;
  };
  /** The columns each status holds (cash_sessions_status_columns). */
  const move = async (id: string, status: string) => {
    const who = (
      await env.one(
        "insert into core.accounts (kind, role, full_name) values ('staff', 'cashier', 'Test') returning id",
      )
    ).id;
    const counted = `declared_millimes = 0, declared_at = now(), counted_millimes = 0, expected_at_count_millimes = 0, counted_at = now(),
                     counted_by = '${who}'`;
    const confirmed = `${counted}, driver_confirmed_at = now(), driver_agreed = true`;
    const other = (
      await env.one(
        "insert into core.accounts (kind, role, full_name) values ('staff', 'accountant', 'Test') returning id",
      )
    ).id;
    const set: Record<string, string> = {
      declared: "declared_millimes = 0, declared_at = now()",
      counted,
      gapPending: confirmed,
      escalated: `${confirmed}, escalated_by = '${other}', escalated_at = now(), escalation_reason = 'x'`,
      closed: `${confirmed}, closed_at = now()`,
    };
    await env.q(
      `update gestion.cash_sessions set status = '${status}', ${set[status]} where id = $1`,
      [id],
    );
  };
  const cashAlert = (kind: string, rule: string, role: string, id: string) =>
    alert({ kind, rule, role, entity: "cash_session", entityId: id });

  it("RA7 BO-01: ceilingWarn, cashCeiling and cashNotRemitted close when the session is no longer open or declared", async () => {
    const id = await session();
    const ids = [
      await cashAlert("ceilingWarn", "R701", "logistics", id),
      await cashAlert("cashCeiling", "R304", "logistics", id),
      await cashAlert("cashNotRemitted", "R304", "logistics", id),
    ];
    await pass(next());
    await move(id, "declared");
    await closes(ids, () => move(id, "counted"));
  });

  it("RA7 BO-01: cashGap closes when the session is escalated or closed, cashEscalated only when closed, cashCollectionGap (R703) never by itself", async () => {
    for (const end of ["escalated", "closed"]) {
      const id = await session();
      const gap = await cashAlert("cashGap", "R703", "accountant", id);
      // The count is compared with what the driver says he collected: a customer who paid less leaves no gap at the count.
      const paidLess = await cashAlert("cashCollectionGap", "R703", "accountant", id);
      await pass(next());
      await move(id, "gapPending");
      await closes([gap], () => move(id, end));
      await stillOpen(paidLess);
    }
    const id = await session();
    await move(id, "escalated");
    const a = await cashAlert("cashEscalated", "R704", "management", id);
    await closes([a], () =>
      env.q(
        `update gestion.cash_sessions set status = 'closed', resolved_decision = 'justified', resolved_by = escalated_by, resolved_at = now(),
                resolution_reason = 'x', closed_at = now() where id = $1`,
        [id],
      ),
    );
  });

  it("RA7 BO-01: every other kind closes only by a click, and an id that is not a uuid never breaks the pass", async () => {
    const m = await order({ orderStatus: "canceled" });
    const click = [
      "proofFar",
      "proofCodeRepeated",
      "proofRejected",
      "proofTampered",
      "proofStateChanged",
      "driverAlertsRepeated",
      "ttnDown",
      "ttnRejected",
      "cashCollectionGap",
    ];
    const open: string[] = [];
    for (const kind of click) open.push(await alert({ kind, entity: "order", entityId: m.order }));
    for (const [kind, rule, role, entity] of KINDS.map(
      ([k, r, o]) =>
        [
          k,
          r,
          o,
          k.startsWith("cash") || k === "ceilingWarn"
            ? "cash_session"
            : k === "agentValidationRequested"
              ? "parcel"
              : "order",
        ] as const,
    ))
      // GES-03: `vehiclePaperEnding` is the server's too: it closes any that no vehicle paper calls for (below)
      if (!click.includes(kind) && kind !== "vehiclePaperEnding")
        open.push(await alert({ kind, rule, role, entity, entityId: "not-a-uuid" }));
    const orphan = await alert({
      kind: "vehiclePaperEnding",
      rule: "R302",
      role: "logistics",
      entity: "vehicle",
      entityId: "not-a-uuid",
    });
    const at = next();
    expect((await pass(at)).skipped).toBeUndefined();
    for (const id of open) await stillOpen(id);
    await closedAt(orphan, at);
  });

  it("RA7 BO-01: a click-handled alert opened again whose subject is settled is closed by the next pass", async () => {
    const m = await order({ orderStatus: "confirmed" });
    const id = await orderAlert("confirmationWaiting", "R210", "agent", m.order);
    const s = await env.staff("agent");
    await patch(s, id, { handled: true });
    expect((await patch(s, id, { handled: false })).statusCode).toBe(200);
    const at = next();
    await pass(at);
    await closedAt(id, at);
  });

  it("RA7 R407: gestion.mission_alert refuses any triple but proofMissing for the agents", async () => {
    await expect(
      env.q(
        "select gestion.mission_alert('proofFar', 'R403', 'agent', gen_random_uuid(), null, '{}', 'x', now())",
      ),
    ).rejects.toMatchObject({ code: "22023" });
  });

  it("RA7 BO-01: the worker may only execute the pass", async () => {
    for (const q of [
      "select gestion.close_cash_alerts(now())",
      "select id from gestion.staff_alerts",
      "update gestion.staff_alerts set handled_at = now()",
    ]) {
      const c = new pg.Client({ connectionString: env.url("fastgo_worker") });
      await c.connect();
      await expect(c.query(q), q).rejects.toMatchObject({ code: "42501" });
      await c.end();
    }
  });
});

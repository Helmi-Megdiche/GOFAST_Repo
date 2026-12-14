import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { PROOF_LEVELS } from "@fastgo/domain";
import { sql } from "drizzle-orm";
import pg from "pg";
import { parse } from "yaml";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Db } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import { OrdersRepo } from "../orders/orders.repo.ts";
import type { Actor } from "../http/session.ts";
import { expectDbError, seedMerchants, startTestDb, type TestDb } from "./harness.ts";

// GH-120a (migration 0015): core.pickup_arrivals(uuid[]), the one way the order read learns when the driver arrived. A customer cannot read
// missions (staff only), so a definer answers, with the arrival time and nothing else of the mission (no driver).
let db: TestDb;
let ids: Awaited<ReturnType<typeof seedMerchants>>;
const opened: Db[] = [];
const app = () => {
  const d = new Db(db.url("fastgo_app"), 4);
  opened.push(d);
  return d;
};
let appDb: Db;
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);
const owner = (): Actor => ({ userId: ids.userA, accountId: ids.companyA, role: "merchant" });
const stranger = (): Actor => ({ userId: ids.userB, accountId: ids.companyB, role: "merchant" });
const staffIds: Record<string, string> = {};
const staff = (role: string): Actor => ({
  userId: staffIds[role]!,
  accountId: staffIds[role]!,
  role: role as Actor["role"],
});
type Arrival = { order_id: string; arrived_at: string | null };
const arrivals = async (actor: Actor, orders: string[]): Promise<Arrival[]> =>
  (
    await appDb.withActor(actor, (tx) =>
      tx.execute(
        sql`select * from core.pickup_arrivals(${sql.raw(`array[${orders.map((o) => `'${o}'`).join(",")}]::uuid[]`)})`,
      ),
    )
  ).rows as Arrival[];

/** The list maximum of the contract: the cap of the function is that number, read here and never chosen. */
const PAGE_MAX = (
  parse(
    readFileSync(
      createRequire(import.meta.url).resolve("@fastgo/contract/openapi.bundled.yaml"),
      "utf8",
    ),
  ) as {
    components: { parameters: { Limit: { schema: { maximum: number } } } };
  }
).components.parameters.Limit.schema.maximum;

let seq = 0;
async function newOrder(company = ids.companyA, status = "assigned"): Promise<string> {
  seq += 1;
  const id = randomUUID();
  const recipient = randomUUID();
  await q(
    `insert into core.recipients (id, owner_company_id, name, phone_e164) values ($1, $2, 'D', '+21620000099')`,
    [recipient, company],
  );
  const address = company === ids.companyA ? ids.addressA : ids.addressB;
  await q(
    `insert into core.orders (id, tracking_number, owner_company_id, created_by, service, payment_mode, freight_payer, total_millimes, pickup_address_id, recipient_id, status, pickup_slot_start, pickup_slot_end)
     values ($1, $2, $3, $4, 'standard', 'cashPickup', 'sender', 5000, $5, $6, $7, '2026-11-20T08:00:00Z', '2026-11-20T10:00:00Z')`,
    [
      id,
      `FG-R${String(seq).padStart(3, "0")}-0000`,
      company,
      company === ids.companyA ? ids.userA : ids.userB,
      address,
      recipient,
      status,
    ],
  );
  return id;
}
const mission = async (
  order: string,
  o: {
    kind?: string;
    status?: string;
    arrivedAgo?: string | null;
    endReason?: string | null;
    offeredAgo?: string;
  } = {},
) =>
  q(
    `insert into core.missions (order_id, kind, status, accepted_at, refusal_reason, arrived_at, end_reason, offered_at)
     values ($1, $2, $3, '2000-01-01T00:00:00Z', case when $3::text = 'refused' then 'indisponible' end, ${o.arrivedAgo ? `now() - interval '${o.arrivedAgo}'` : "null"}, $4, now() - interval '${o.offeredAgo ?? "0 minutes"}')`,
    [order, o.kind ?? "pickup", o.status ?? "accepted", o.endReason ?? null],
  );

beforeAll(async () => {
  db = await startTestDb();
  ids = await seedMerchants(db);
  appDb = app();
  for (const role of [
    "agent",
    "operations",
    "logistics",
    "customer_service",
    "admin",
    "accountant",
    "management",
    "cashier",
    "driver",
  ]) {
    staffIds[role] = randomUUID();
    await q("insert into core.accounts (id, kind, role, full_name) values ($1, 'staff', $2, $3)", [
      staffIds[role],
      role,
      `Staff ${role}`,
    ]);
  }
}, 120_000);
afterAll(async () => {
  await Promise.all(opened.map((d) => d.close()));
  await db?.stop();
});

describe("GH-120a pickup_arrivals: what it returns", () => {
  it("returns the arrival of the pickup mission that counts, and the same pick rule as lock_order", async () => {
    const arrivedOrder = await newOrder();
    await mission(arrivedOrder, { arrivedAgo: "10 minutes" });
    const notYet = await newOrder();
    await mission(notYet, {});
    const noMission = await newOrder();
    const rows = await arrivals(owner(), [arrivedOrder, notYet, noMission]);
    const by = Object.fromEntries(rows.map((r) => [r.order_id, r.arrived_at]));
    expect(by[arrivedOrder]).not.toBeNull();
    expect(by[notYet]).toBeNull();
    expect(by[noMission]).toBeNull();
    expect(rows.every((r) => Object.keys(r).sort().join() === "arrived_at,order_id")).toBe(true); // nothing else of the mission, no driver
  });

  it("ignores a refused, an expired and an ended mission, and a delivery mission; the latest offered one that counts wins", async () => {
    const o = await newOrder();
    await mission(o, { status: "refused", arrivedAgo: "50 minutes", offeredAgo: "60 minutes" });
    await mission(o, { status: "expired", arrivedAgo: "40 minutes", offeredAgo: "55 minutes" });
    await mission(o, {
      endReason: "driverRemoved",
      arrivedAgo: "30 minutes",
      offeredAgo: "50 minutes",
    });
    await mission(o, { kind: "delivery", arrivedAgo: "20 minutes", offeredAgo: "5 minutes" });
    expect((await arrivals(owner(), [o]))[0]!.arrived_at).toBeNull(); // nothing counts: not arrived
    // GH-26 B1 (0028): one ACTIVE pickup mission per order, so the older mission that counts is a finished one (a pickup that was done: a rescheduled order).
    await mission(o, { status: "finished", arrivedAgo: "15 minutes", offeredAgo: "10 minutes" });
    expect((await arrivals(owner(), [o]))[0]!.arrived_at).not.toBeNull();
    await mission(o, { offeredAgo: "1 minutes" }); // a newer mission that has not arrived replaces it, as in lock_order
    expect((await arrivals(owner(), [o]))[0]!.arrived_at).toBeNull();
  });

  it("answers an order of another owner, and an unknown id, with no row and no error (the same answer, no existence leak)", async () => {
    const mine = await newOrder();
    await mission(mine, { arrivedAgo: "5 minutes" });
    const theirs = await newOrder(ids.companyB);
    await mission(theirs, { arrivedAgo: "5 minutes" });
    expect(await arrivals(stranger(), [mine])).toEqual([]);
    expect((await arrivals(stranger(), [mine, theirs])).map((r) => r.order_id)).toEqual([theirs]);
    expect(await arrivals(owner(), [randomUUID()])).toEqual([]);
    expect(await arrivals(owner(), [theirs, randomUUID()])).toEqual([]);
  });

  it("an empty array answers nothing", async () => {
    expect(await arrivals(owner(), [])).toEqual([]);
  });
});

describe("GH-120a pickup_arrivals: who may read (RV-19, RV-20)", () => {
  it.each(["agent", "operations", "logistics", "customer_service", "admin"])(
    "staff role %s (staff_reads_orders) sees any arrival",
    async (role) => {
      const o = await newOrder();
      await mission(o, { arrivedAgo: "5 minutes" });
      expect((await arrivals(staff(role), [o]))[0]!.arrived_at).not.toBeNull();
    },
  );
  it.each(["accountant", "management", "cashier", "driver"])(
    "staff role %s, who does not read orders, sees nothing",
    async (role) => {
      const o = await newOrder();
      await mission(o, { arrivedAgo: "5 minutes" });
      expect(await arrivals(staff(role), [o])).toEqual([]);
    },
  );
  it("RV-19: a session that CLAIMS a staff role while the stored account is not staff sees nothing of another's order", async () => {
    const o = await newOrder();
    await mission(o, { arrivedAgo: "5 minutes" });
    const liar: Actor = { userId: ids.userB, accountId: ids.companyB, role: "agent" }; // stored: a merchant of another company
    expect(await arrivals(liar, [o])).toEqual([]);
    const liarStaffNames: Actor = { userId: randomUUID(), accountId: randomUUID(), role: "admin" }; // no such account at all
    expect(await arrivals(liarStaffNames, [o])).toEqual([]);
  });
  it("RV-20: a closed account sees nothing, even the order of its company (and sees it before it is closed)", async () => {
    const member = randomUUID();
    await q(
      "insert into core.accounts (id, kind, role, full_name) values ($1, 'merchant', 'merchant', 'Membre')",
      [member],
    );
    const o = await newOrder();
    await mission(o, { arrivedAgo: "5 minutes" });
    const actor: Actor = { userId: member, accountId: ids.companyA, role: "merchant" };
    expect(await arrivals(actor, [o])).toHaveLength(1); // control: the same call answers while the account is active
    // 0016: a closed account is an erased one (CHECK accounts_closed_erased), so the close clears the identity columns too.
    await q(
      "update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, email = null, google_sub = null, password_hash = null, phone_verified_at = null where id = $1",
      [member],
    );
    expect(await arrivals(actor, [o])).toEqual([]);
  });
});

/** The quoted values of the CHECK of `table` that mentions `column`, read from the catalog (never typed here). */
async function checkValues(table: string, column: string): Promise<string[]> {
  const rows = (
    await q(
      `select pg_get_constraintdef(oid) as def from pg_constraint where conrelid = $1::regclass and contype = 'c' and pg_get_constraintdef(oid) ~ $2`,
      [table, String.raw`\m${column}\M.*(IN|ANY)`],
    )
  ).rows as { def: string }[];
  expect(rows, `the CHECK on ${table}.${column}`).toHaveLength(1);
  return [...rows[0]!.def.matchAll(/'([A-Za-z_]+)'/g)].map((m) => m[1]!);
}

describe("GH-120a pickup_arrivals: the stored role list is the one of core.staff_reads_orders (the two lists cannot drift)", () => {
  it("for every role the database accepts: staff_reads_orders() under that role equals 'the definer shows another customer's order to an active account with that stored role'", async () => {
    const roles = await checkValues("core.accounts", "role");
    expect(roles.length, "the roles read from the CHECK").toBeGreaterThan(8);
    const order = await newOrder(); // company A's order
    await mission(order, { arrivedAgo: "5 minutes" });
    const seen: Record<string, boolean> = {};
    for (const role of roles) {
      const id = randomUUID();
      const kind = role === "individual" ? "customer" : role === "merchant" ? "merchant" : "staff";
      await q("insert into core.accounts (id, kind, role, full_name) values ($1, $2, $3, $4)", [
        id,
        kind,
        role,
        `Drift ${role}`,
      ]);
      // an actor of ANOTHER owner (a stranger's company id), so only a staff role can see this order
      const actor: Actor = { userId: id, accountId: randomUUID(), role: role as Actor["role"] };
      const staffReads = (
        await appDb.withActor(actor, (tx) => tx.execute(sql`select core.staff_reads_orders() as s`))
      ).rows[0] as { s: boolean };
      const definerShows = (await arrivals(actor, [order])).length > 0;
      seen[role] = staffReads.s;
      expect(definerShows, `role ${role}: pickup_arrivals shows the order = ${staffReads.s}`).toBe(
        staffReads.s,
      );
    }
    // the control: the comparison is not between two empty answers
    expect(
      Object.values(seen).filter(Boolean).length,
      "roles that read orders",
    ).toBeGreaterThanOrEqual(5);
    expect(
      Object.values(seen).filter((v) => !v).length,
      "roles that do not",
    ).toBeGreaterThanOrEqual(4);
  });
});

describe("GH-120a: the proof levels of the database, of the domain and of the contract are one list", () => {
  it("the CHECK of parcels.proof_level (0004, read from pg_constraint) equals PROOF_LEVELS of the domain", async () => {
    expect([...(await checkValues("core.parcels", "proof_level"))].sort()).toEqual(
      [...PROOF_LEVELS].sort(),
    );
  });
});

describe("GH-120a pickup_arrivals: the cap, the rights, the shape", () => {
  it("accepts a page maximum of ids (the contract's) and refuses one more, with an error", async () => {
    const ids100 = Array.from({ length: PAGE_MAX }, () => randomUUID());
    expect(await arrivals(owner(), ids100)).toEqual([]);
    await expectDbError(arrivals(owner(), [...ids100, randomUUID()]), /too many/i);
  });
  it("only fastgo_app may call it: the worker and the readonly login are refused, and PUBLIC has no right", async () => {
    const r = await q(
      `select has_function_privilege('fastgo_app', p.oid, 'execute') as app, has_function_privilege('fastgo_worker', p.oid, 'execute') as worker,
              has_function_privilege('fastgo_readonly', p.oid, 'execute') as ro, has_function_privilege('public', p.oid, 'execute') as pub,
              pg_get_userbyid(p.proowner) as owner, p.prosecdef as definer, p.proconfig::text as cfg
         from pg_proc p where p.pronamespace = 'core'::regnamespace and p.proname = 'pickup_arrivals'`,
    );
    expect(r.rows).toEqual([
      {
        app: true,
        worker: false,
        ro: false,
        pub: false,
        owner: "fastgo_order_writer",
        definer: true,
        cfg: expect.stringContaining("search_path=pg_catalog, core"),
      },
    ]);
    for (const login of ["fastgo_worker", "fastgo_readonly"] as const) {
      const client = new pg.Client({ connectionString: db.url(login) });
      await client.connect();
      try {
        await expect(
          client.query("select * from core.pickup_arrivals(array[]::uuid[])"),
        ).rejects.toThrow(/permission denied/);
      } finally {
        await client.end();
      }
    }
  });
});

describe("GH-120a F1 (RV-28): an assigned order the definer does not answer for is never shown as free", () => {
  it("a session claim of agent over a stored accountant: RLS shows the order, pickup_arrivals returns no row, and the read fails with a 500 instead of a free cancel", async () => {
    const o = await newOrder();
    await mission(o, { arrivedAgo: "10 minutes" }); // the driver is there: the true answer is withFee, so `free` would be a false fact
    const liar: Actor = {
      userId: staffIds.accountant!,
      accountId: staffIds.accountant!,
      role: "agent",
    };
    const repo = new OrdersRepo(appDb);
    const err = await repo.get(liar, o).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe("INTERNAL_ERROR");
    // the same read with an honest claim answers, so the failure above is the missing definer row and nothing else
    const honest = await repo.get(
      { userId: staffIds.agent!, accountId: staffIds.agent!, role: "agent" },
      o,
    );
    expect(honest?.cancel_option.option).toBe("withFee");
  });
});

describe("GH-120a F2 (RV-15): one pick rule for the pickup mission", () => {
  // `lock_order` (0012) and `pickup_arrivals` (0015) each carry the ORDER BY that says which mission counts. They are two copies of one rule, so the
  // test runs both on the same fixtures and compares the arrival each one picks. A change of the rule in only one of them turns it red.
  it("lock_order and pickup_arrivals pick the same arrival, for refused, expired, ended, delivery, older, newer and tied offers", async () => {
    const t0 = (await q("select now() - interval '2 hours' as t")).rows[0].t as Date;
    const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);
    const add = (
      order: string,
      o: {
        kind?: string;
        status?: string;
        offered: number;
        arrived: number | null;
        endReason?: string | null;
      },
    ) =>
      q(
        `insert into core.missions (order_id, kind, status, arrived_at, end_reason, offered_at, created_at, accepted_at, refusal_reason) values ($1, $2, $3, $4, $5, $6, $7, '2000-01-01T00:00:00Z', case when $3::text = 'refused' then 'indisponible' end)`,
        [
          order,
          o.kind ?? "pickup",
          o.status ?? "accepted",
          o.arrived === null ? null : at(o.arrived),
          o.endReason ?? null,
          at(o.offered),
          at(o.offered),
        ],
      );
    const everything = await newOrder();
    await add(everything, { status: "refused", offered: 1, arrived: 11 });
    await add(everything, { status: "expired", offered: 2, arrived: 12 });
    await add(everything, { endReason: "driverRemoved", offered: 3, arrived: 13 });
    await add(everything, { kind: "delivery", offered: 90, arrived: 91 });
    await add(everything, { offered: 10, arrived: 14 }); // the only one that counts
    const newerWins = await newOrder();
    await add(newerWins, { status: "finished", offered: 10, arrived: 20 }); // GH-26 B1: the older one is a finished pickup, only one is active
    await add(newerWins, { offered: 30, arrived: 41 });
    const newerNotArrived = await newOrder();
    await add(newerNotArrived, { status: "finished", offered: 10, arrived: 20 });
    await add(newerNotArrived, { offered: 30, arrived: null }); // the newer one has not arrived: the answer is null
    const sameOffer = await newOrder(); // same `offered_at`: the later `created_at` decides
    await q(
      `insert into core.missions (order_id, kind, status, arrived_at, offered_at, created_at, accepted_at) values
         ($1, 'pickup', 'finished', $2, $4, $4, '2000-01-01T00:00:00Z'), ($1, 'pickup', 'accepted', $3, $4, $5, '2000-01-01T00:00:00Z')`,
      [sameOffer, at(21), at(22), at(40), at(41)],
    );
    const deliveryOnly = await newOrder();
    await add(deliveryOnly, { kind: "delivery", offered: 10, arrived: 20 });
    const noMission = await newOrder();
    const orders = [everything, newerWins, newerNotArrived, sameOffer, deliveryOnly, noMission];

    const viaDefiner = Object.fromEntries(
      (await arrivals(staff("agent"), orders)).map((r) => [
        r.order_id,
        r.arrived_at ? new Date(r.arrived_at).getTime() : null,
      ]),
    );
    const viaLock: Record<string, number | null> = {};
    for (const o of orders) {
      const r = (
        await appDb.withActor(staff("agent"), (tx) =>
          tx.execute(sql`select core.lock_order(${o}::uuid) as r`),
        )
      ).rows[0] as { r: { pickup_arrived_at: string | null } };
      viaLock[o] = r.r.pickup_arrived_at ? new Date(r.r.pickup_arrived_at).getTime() : null;
    }
    expect(viaDefiner).toEqual(viaLock);
    // and the picks are the ones the rule says, so two copies that drifted together would still be caught
    expect(viaLock[everything]).toBe(at(14).getTime());
    expect(viaLock[newerWins]).toBe(at(41).getTime());
    expect(viaLock[newerNotArrived]).toBeNull();
    expect(viaLock[sameOffer]).toBe(at(22).getTime());
    expect(viaLock[deliveryOnly]).toBeNull();
    expect(viaLock[noMission]).toBeNull();
  });
});

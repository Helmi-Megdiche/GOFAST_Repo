import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BACKOFFICE_ROLES,
  FAILURE_REASONS,
  rightOf,
  type BackofficeRole,
  type RightRow,
} from "@fastgo/domain";
import { Db } from "../db/index.ts";
import type { Actor } from "../http/session.ts";
import { readyDriver } from "./driver-ready.ts";
import { expectDbError, seedMerchants, startTestDb, type TestDb } from "./harness.ts";

// GH-26 (26a): migration 0028 at the database level, ruling by ruling (PLAN-PR-26.md, section 4; supervisor review 7518706371).
// The HTTP behaviour is in dispatch.int.test.ts.

let db: TestDb;
let ids: Awaited<ReturnType<typeof seedMerchants>>;
const opened: Db[] = [];
const open = (role: "fastgo_app" | "fastgo_worker" = "fastgo_app") => {
  const d = new Db(db.url(role), 4);
  opened.push(d);
  return d;
};
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);
const one = async (text: string, values: unknown[] = []) => (await q(text, values)).rows[0];

/** One active staff account per back-office role, and one driver. */
const staffIds = {} as Record<BackofficeRole | "driver", string>;
const as = (role: BackofficeRole | "driver"): Actor => ({
  userId: staffIds[role],
  accountId: staffIds[role],
  role,
});
/** A second person of the same role (R1: validation by someone else). */
let secondOps: string;
const asSecondOps = (): Actor => ({ userId: secondOps, accountId: secondOps, role: "operations" });

let seq = 0;
/** A received order of company A with two to_collect parcels, made as the API makes it. */
async function newOrder(extra: Record<string, unknown> = {}): Promise<string> {
  seq += 1;
  const id = randomUUID();
  const recipient = randomUUID();
  await q(
    `insert into core.recipients (id, owner_company_id, name, phone_e164) values ($1, $2, 'D', '+21620000099')`,
    [recipient, ids.companyA],
  );
  const row: Record<string, unknown> = {
    id,
    tracking_number: `FG-D${String(seq).padStart(3, "0")}-0000`,
    owner_company_id: ids.companyA,
    created_by: ids.userA,
    service: "standard",
    payment_mode: "cashPickup",
    freight_payer: "sender",
    total_millimes: 5000,
    pickup_address_id: ids.addressA,
    recipient_id: recipient,
    ...extra,
  };
  const cols = Object.keys(row);
  await q(
    `insert into core.orders (${cols.join(", ")}) values (${cols.map((_, i) => `$${i + 1}`).join(", ")})`,
    cols.map((c) => row[c]),
  );
  await q(
    `insert into core.parcels (order_id, size, weight_declared_g, proof_level, position) values ($1, 'small', 800, 'codeOrPhotoWithPosition', 1), ($1, 'small', 900, 'codeOrPhotoWithPosition', 2)`,
    [id],
  );
  return id;
}

beforeAll(async () => {
  db = await startTestDb();
  ids = await seedMerchants(db);
  for (const role of [...BACKOFFICE_ROLES, "driver"] as const) {
    staffIds[role] = randomUUID();
    await q("insert into core.accounts (id, kind, role, full_name) values ($1, 'staff', $2, $3)", [
      staffIds[role],
      role,
      `Test ${role}`,
    ]);
  }
  secondOps = randomUUID();
  await q(
    "insert into core.accounts (id, kind, role, full_name) values ($1, 'staff', 'operations', 'Test operations 2')",
    [secondOps],
  );
  await readyDriver(q, staffIds.driver, { seen: AT }); // GH-290 R302: zones, papers and presence at the fixed time of these tests
});
afterAll(async () => {
  await Promise.all(opened.map((d) => d.close()));
  await db?.stop();
});

describe("GH-26 R8 S2: 0028 re-creates assert_order_actor from 0016 and adds core.order_mode_allows", () => {
  // mode of order_mode_allows -> the row of the rights matrix and what a cell must be for the role to pass
  const MODES: { mode: string; row: RightRow; only?: "D" }[] = [
    { mode: "confirm", row: "DR05" },
    { mode: "cancel", row: "DR06" },
    { mode: "queue", row: "DR07" },
    { mode: "assign", row: "DR08" },
    { mode: "incident", row: "DR10" },
    { mode: "lost", row: "DR11" },
    { mode: "lostValidate", row: "DR11", only: "D" },
  ];

  it("S2: order_mode_allows(mode, stored role) equals the cell of the rights matrix, role by role (DR05, DR06, DR07, DR08, DR10, DR11)", async () => {
    for (const { mode, row, only } of MODES) {
      for (const role of BACKOFFICE_ROLES) {
        const cell = rightOf(role, row);
        const expected = only ? cell === only : cell !== "–";
        const got = (await one("select core.order_mode_allows($1, $2) as ok", [mode, role])).ok;
        expect([mode, role, got]).toEqual([mode, role, expected]);
      }
      // roles the matrix does not know: no staff right
      for (const role of ["driver", "individual", "merchant"]) {
        expect([
          mode,
          role,
          (await one("select core.order_mode_allows($1, $2) as ok", [mode, role])).ok,
        ]).toEqual([mode, role, false]);
      }
    }
    // an unknown mode is allowed to nobody
    expect((await one("select core.order_mode_allows('nope', 'admin') as ok")).ok).toBe(false);
  });

  it("the definers see the same list: lock_order(order, mode) passes for the roles of the cell and answers `order not found` for the others", async () => {
    const order = await newOrder();
    const app = open();
    for (const { mode, row, only } of MODES.filter((m) => m.mode !== "queue")) {
      for (const role of BACKOFFICE_ROLES) {
        const cell = rightOf(role, row);
        const allowed = only ? cell === only : cell !== "–";
        const call = app.withActor(as(role), (tx) =>
          tx.execute(sql`select core.lock_order(${order}::uuid, ${mode})`),
        );
        if (allowed) await call;
        else await expectDbError(call, /order not found/);
      }
      await expectDbError(
        app.withActor(as("driver"), (tx) =>
          tx.execute(sql`select core.lock_order(${order}::uuid, ${mode})`),
        ),
        /order not found/,
      );
    }
  });

  it("the cancel, confirm and creator modes of 0016 still answer as they did (the owner passes cancel and creator, not confirm)", async () => {
    const order = await newOrder();
    const app = open();
    const owner: Actor = { userId: ids.userA, accountId: ids.companyA, role: "merchant" };
    const stranger: Actor = { userId: ids.userB, accountId: ids.companyB, role: "merchant" };
    await app.withActor(owner, (tx) =>
      tx.execute(sql`select core.lock_order(${order}::uuid, 'cancel')`),
    );
    await app.withActor(owner, (tx) =>
      tx.execute(sql`select core.lock_order(${order}::uuid, 'creator')`),
    );
    await expectDbError(
      app.withActor(owner, (tx) =>
        tx.execute(sql`select core.lock_order(${order}::uuid, 'confirm')`),
      ),
      /order not found/,
    );
    await expectDbError(
      app.withActor(stranger, (tx) =>
        tx.execute(sql`select core.lock_order(${order}::uuid, 'cancel')`),
      ),
      /order not found/,
    );
    // an owner is never a dispatcher: the staff modes do not look at the owner
    await expectDbError(
      app.withActor(owner, (tx) =>
        tx.execute(sql`select core.lock_order(${order}::uuid, 'assign')`),
      ),
      /order not found/,
    );
  });

  it("R8: the first read of the account row in assert_order_actor is FOR SHARE, before any read of an order (the #23 close race)", async () => {
    const def = (
      await one(
        "select pg_get_functiondef('core.assert_order_actor(uuid, text)'::regprocedure) as d",
      )
    ).d as string;
    const share = def.search(/from core\.accounts[^;]*for share/i);
    const orders = def.search(/from core\.orders/i);
    expect(share).toBeGreaterThan(-1);
    expect(orders).toBeGreaterThan(-1);
    expect(share).toBeLessThan(orders);
    expect(def).toMatch(/order_mode_allows/);
  });

  describe("R8: a definer of 26a waits for a close in flight, then refuses the closed account (two connections)", () => {
    async function inTx(actor: Actor): Promise<pg.Client> {
      const c = new pg.Client({ connectionString: db.url("fastgo_app") });
      await c.connect();
      await c.query("begin");
      await c.query(
        "select set_config('app.user_id', $1, true), set_config('app.company_id', $2, true), set_config('app.role', $3, true)",
        [actor.userId, actor.accountId, actor.role],
      );
      return c;
    }
    const pending = async (p: Promise<unknown>, ms = 400): Promise<boolean> => {
      let done = false;
      void p.then(
        () => (done = true),
        () => (done = true),
      );
      await new Promise((r) => setTimeout(r, ms));
      return !done;
    };

    it.each(["assign", "incident", "lost", "lostValidate"])(
      "lock_order(order, '%s') as an active staff account waits for the close that holds the account FOR UPDATE, then answers forbidden",
      async (mode) => {
        const order = await newOrder();
        const who = randomUUID();
        await q(
          "insert into core.accounts (id, kind, role, full_name) values ($1, 'staff', 'operations', 'Ops close')",
          [who],
        );
        const closer = new pg.Client({ connectionString: db.url("postgres") });
        await closer.connect();
        await closer.query("begin");
        await closer.query(
          "update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, email = null where id = $1",
          [who],
        );
        const writer = await inTx({ userId: who, accountId: who, role: "operations" });
        const settled = writer.query("select core.lock_order($1, $2)", [order, mode]).then(
          () => "ok",
          (e: Error) => e.message,
        );
        expect([mode, await pending(settled)]).toEqual([mode, true]);
        await closer.query("commit");
        expect(await settled).toMatch(/forbidden/);
        await writer.query("rollback");
        await writer.end();
        await closer.end();
      },
    );
  });
});

// ---- helpers of the later rulings ----------------------------------------------------------------------------------------------
const AT = "2026-12-30T10:00:00.000Z";
const parcelsOf = async (order: string) =>
  (await q("select id from core.parcels where order_id = $1 order by position", [order])).rows.map(
    (r) => r.id as string,
  );
const statusOf = async (table: "orders" | "parcels", id: string) =>
  (await one(`select status from core.${table} where id = $1`, [id])).status as string;
/** An order on the road with two parcels `in_transit`: a loss can be declared on either. */
async function onTheRoad(): Promise<{ order: string; parcels: string[] }> {
  const order = await newOrder();
  await q("update core.parcels set status = 'in_transit' where order_id = $1", [order]);
  await q("update core.orders set status = 'in_transit' where id = $1", [order]);
  return { order, parcels: await parcelsOf(order) };
}
const counts = async (order: string) =>
  await one(
    `select (select count(*) from core.status_events where order_id = $1)::int as events,
              (select count(*) from core.loss_declarations where order_id = $1)::int as declarations,
              (select count(*) from gestion.audit_events where entity_id = $1::text or details->>'order_id' = $1::text)::int as audits`,
    [order],
  );

const declare = (a: Actor, parcel: string, expected = "in_transit", reason = "colis introuvable") =>
  open().withActor(a, async (tx) => {
    const r = await tx.execute(
      sql`select (core.declare_loss(${parcel}::uuid, ${expected}, ${reason}, ${AT}::timestamptz))->>'id' as id`,
    );
    return (r.rows as { id: string }[])[0]!.id;
  });
const validate = (
  a: Actor,
  declaration: string,
  expected = "in_transit",
  orderFrom = "in_transit",
  orderTo = "in_transit",
) =>
  open().withActor(a, (tx) =>
    tx.execute(
      sql`select core.validate_loss(${declaration}::uuid, ${expected}, ${orderFrom}, ${orderTo}, ${AT}::timestamptz)`,
    ),
  );

describe("GH-26 R1 (DR11, technique-api.md:65): a loss is declared, then validated by someone else", () => {
  it("the table is closed to the app login: no direct read or write, whatever the role", async () => {
    const { parcels } = await onTheRoad();
    const id = await declare(as("operations"), parcels[0]!);
    const app = open();
    for (const stmt of [
      "select * from core.loss_declarations",
      "update core.loss_declarations set validated_by = declared_by",
      "delete from core.loss_declarations",
      `insert into core.loss_declarations (parcel_id, order_id, declared_by, declared_at, reason_note) select parcel_id, order_id, declared_by, declared_at, 'x' from core.loss_declarations where id = '${id}'`,
    ])
      await expectDbError(
        app.withActor(as("admin"), (tx) => tx.execute(sql.raw(stmt))),
        /permission denied/i,
      );
  });

  it("Ops, Agt and Log declare; Adm, SC, Dir and the driver are refused (not found, nothing written)", async () => {
    for (const role of ["operations", "agent", "logistics"] as const) {
      const { parcels } = await onTheRoad();
      const id = await declare(as(role), parcels[0]!);
      const row = await one(
        "select declared_by, validated_by, reason_note from core.loss_declarations where id = $1",
        [id],
      );
      expect(row).toEqual({
        declared_by: staffIds[role],
        validated_by: null,
        reason_note: "colis introuvable",
      });
      expect(await statusOf("parcels", parcels[0]!)).toBe("in_transit"); // a declaration moves no parcel
    }
    for (const role of [
      "admin",
      "customer_service",
      "management",
      "accountant",
      "cashier",
      "driver",
    ] as const) {
      const { order, parcels } = await onTheRoad();
      await expectDbError(declare(as(role), parcels[0]!), /not found/i);
      expect(await counts(order)).toEqual({ events: 0, declarations: 0, audits: 0 });
    }
  });

  it("a declaration is refused for a parcel that cannot be lost (state compare-and-set), with nothing written", async () => {
    const { order, parcels } = await onTheRoad();
    await q("update core.parcels set status = 'handed_over' where id = $1", [parcels[0]!]);
    await expectDbError(declare(as("operations"), parcels[0]!, "in_transit"), /state conflict/i);
    await expectDbError(declare(as("operations"), parcels[0]!, "handed_over"), /state conflict/i);
    expect(await counts(order)).toEqual({ events: 0, declarations: 0, audits: 0 });
    const fresh = await newOrder(); // parcels still `to_collect`: the domain does not allow lost from there
    const [p] = await parcelsOf(fresh);
    await expectDbError(declare(as("operations"), p!, "to_collect"), /state conflict/i);
  });

  it("one open declaration per parcel: a second one is refused (unique index), a parcel of another order is independent", async () => {
    const { parcels } = await onTheRoad();
    await declare(as("agent"), parcels[0]!);
    await expectDbError(declare(as("operations"), parcels[0]!), /loss_declarations_one_open/);
    await declare(as("operations"), parcels[1]!);
  });

  it("R1: the same person validating answers the CHECK, and nothing changes (declaration, parcel, order, events, audit)", async () => {
    const { order, parcels } = await onTheRoad();
    const id = await declare(as("operations"), parcels[0]!);
    const before = await counts(order);
    await expectDbError(validate(as("operations"), id), /loss_declarations_other_validator/);
    expect(await counts(order)).toEqual(before);
    expect(await statusOf("parcels", parcels[0]!)).toBe("in_transit");
    expect(await statusOf("orders", order)).toBe("in_transit");
    expect(
      (await one("select validated_by from core.loss_declarations where id = $1", [id]))
        .validated_by,
    ).toBeNull();
    // the table says it too, for any writer: the owner of the data cannot store a self-validation
    await expectDbError(
      q(
        "update core.loss_declarations set validated_by = declared_by, validated_at = now() where id = $1",
        [id],
      ),
      /loss_declarations_other_validator/,
    );
  });

  it("a second Ops validates: the parcel is lost, the order derives, one event each with the validator, and the audit has both steps", async () => {
    const { parcels } = await onTheRoad();
    const id = await declare(as("operations"), parcels[0]!);
    await validate(asSecondOps(), id, "in_transit", "in_transit", "in_transit");
    expect(await statusOf("parcels", parcels[0]!)).toBe("lost");
    expect(await statusOf("parcels", parcels[1]!)).toBe("in_transit");
    const d = await one(
      "select validated_by, validated_at from core.loss_declarations where id = $1",
      [id],
    );
    expect(d.validated_by).toBe(secondOps);
    expect(d.validated_at).not.toBeNull();
    const ev = await one(
      "select from_status, to_status, actor_id from core.status_events where subject_id = $1 and to_status = 'lost'",
      [parcels[0]!],
    );
    expect(ev).toEqual({ from_status: "in_transit", to_status: "lost", actor_id: secondOps });
    const audits = (
      await q(
        "select action, actor_id, actor_role from gestion.audit_events where entity = 'loss_declaration' and entity_id = $1 order by at, id",
        [id],
      )
    ).rows;
    expect(audits).toEqual([
      { action: "lossDeclared", actor_id: staffIds.operations, actor_role: "operations" },
      { action: "lossValidated", actor_id: secondOps, actor_role: "operations" },
    ]);
  });

  it("the order outcome passed by the API is applied with its own compare-and-set, with an event for the order", async () => {
    const { order, parcels } = await onTheRoad();
    await q("update core.parcels set status = 'handed_over' where id = $1", [parcels[1]!]);
    const id = await declare(as("agent"), parcels[0]!);
    // the order was `in_transit` when the API read it; the other parcel is handed over, so the order is partially delivered
    await validate(asSecondOps(), id, "in_transit", "in_transit", "partially_delivered");
    expect(await statusOf("orders", order)).toBe("partially_delivered");
    expect(
      (
        await one(
          "select count(*)::int as n from core.status_events where order_id = $1 and subject_type = 'order' and to_status = 'partially_delivered' and actor_id = $2",
          [order, secondOps],
        )
      ).n,
    ).toBe(1);
  });

  it("Agt, Log, Adm and the driver cannot validate (not found); a stale parcel state or order state is a conflict; a validated declaration cannot be validated again", async () => {
    const { order, parcels } = await onTheRoad();
    const id = await declare(as("agent"), parcels[0]!);
    for (const role of ["agent", "logistics", "admin", "driver", "customer_service"] as const)
      await expectDbError(validate(as(role), id), /not found/i);
    const before = await counts(order);
    await expectDbError(validate(asSecondOps(), id, "at_depot"), /state conflict/i); // the parcel is not where the API saw it
    await expectDbError(
      validate(asSecondOps(), id, "in_transit", "confirmed", "in_transit"),
      /state conflict/i,
    );
    expect(await counts(order)).toEqual(before);
    await validate(asSecondOps(), id);
    await expectDbError(validate(asSecondOps(), id, "lost"), /state conflict/i);
    await expectDbError(validate(asSecondOps(), randomUUID()), /not found/i);
  });

  it("lock_parcel and lock_loss say what the API needs, after the rights check", async () => {
    const { parcels } = await onTheRoad();
    const id = await declare(as("agent"), parcels[0]!);
    const app = open();
    const locked = await app.withActor(as("operations"), async (tx) => {
      const r = await tx.execute(sql`select core.lock_loss(${id}::uuid) as l`);
      return (r.rows as { l: Record<string, unknown> }[])[0]!.l;
    });
    expect(locked).toMatchObject({
      order_status: "in_transit",
      parcel_status: "in_transit",
      parcels: [
        { id: expect.any(String), status: "in_transit" },
        { id: expect.any(String), status: "in_transit" },
      ],
      declaration: {
        id,
        parcel_id: parcels[0],
        declared_by: staffIds.agent,
        validated_by: null,
        reason: "colis introuvable",
      },
    });
    await expectDbError(
      app.withActor(as("agent"), (tx) => tx.execute(sql`select core.lock_loss(${id}::uuid)`)),
      /not found/i,
    );
    await expectDbError(
      app.withActor(as("admin"), (tx) =>
        tx.execute(sql`select core.lock_parcel(${parcels[0]!}::uuid, 'lost')`),
      ),
      /not found/i,
    );
    // Only the dispatch modes: an owner's mode (cancel, creator, confirm) or any other is refused (42501) before anything is
    // read, so an owner can never read an open declaration (supervisor, 26a round 1).
    for (const mode of ["cancel", "creator", "confirm", "assign", "x", null])
      await expectDbError(
        app.withActor(as("operations"), (tx) =>
          tx.execute(sql`select core.lock_parcel(${parcels[0]!}::uuid, ${mode})`),
        ),
        /forbidden: lock_parcel mode/,
      );
  });
});

describe("GH-26 R2 R501 (DR10): staff retry goes to at_depot only; found brings a lost parcel back to the depot", () => {
  const move = (
    a: Actor,
    parcel: string,
    from: string,
    to: string,
    orderFrom = "in_transit",
    orderTo = "in_transit",
    reason: string | null = null,
  ) =>
    open().withActor(a, async (tx) => {
      const r = await tx.execute(
        sql`select core.move_parcel(${parcel}::uuid, ${from}, ${to}, ${orderFrom}, ${orderTo}, ${reason}, ${AT}::timestamptz) as r`,
      );
      return (r.rows as { r: Record<string, unknown> }[])[0]!.r;
    });
  /** An order `in_transit` whose first parcel failed its delivery once. */
  async function failedOnce(attempts = 1) {
    const road = await onTheRoad();
    await q("update core.parcels set status = 'delivery_failed' where id = $1", [road.parcels[0]]);
    await q("update core.parcels set attempts = $2 where id = $1", [road.parcels[0], attempts]);
    return road;
  }

  it("R2: retry delivery_failed → at_depot by Ops, Agt, Log and Adm, with the parcel event and the staff id; the order stays in_transit", async () => {
    for (const role of ["operations", "agent", "logistics", "admin"] as const) {
      const { order, parcels } = await failedOnce();
      const r = await move(as(role), parcels[0]!, "delivery_failed", "at_depot");
      expect(r).toMatchObject({ id: parcels[0], order_id: order, status: "at_depot", attempts: 1 });
      expect(await statusOf("parcels", parcels[0]!)).toBe("at_depot");
      expect(
        await one(
          "select from_status, to_status, actor_id from core.status_events where subject_id = $1 and to_status = 'at_depot'",
          [parcels[0]],
        ),
      ).toEqual({
        from_status: "delivery_failed",
        to_status: "at_depot",
        actor_id: staffIds[role],
      });
      expect(await statusOf("orders", order)).toBe("in_transit");
    }
  });

  it("R2: the definer refuses `in_transit` as a target, from every state, and writes nothing", async () => {
    for (const from of ["delivery_failed", "at_depot", "lost", "taken"]) {
      const { order, parcels } = await failedOnce();
      await q("update core.parcels set status = $2 where id = $1", [parcels[0], from]);
      const before = await counts(order);
      await expectDbError(move(as("operations"), parcels[0]!, from, "in_transit"), /move refused/i);
      expect(await counts(order)).toEqual(before);
      expect(await statusOf("parcels", parcels[0]!)).toBe(from);
    }
  });

  it("the definer allows only the three staff moves: others (to_collect, handed_over, delivery_failed as a target, canceled) are refused", async () => {
    for (const [from, to] of [
      ["in_transit", "delivery_failed"],
      ["delivery_failed", "handed_over"],
      ["at_depot", "canceled"],
      ["at_depot", "to_collect"],
      ["at_depot", "lost"], // a loss goes through the two steps of R1
      ["in_transit", "at_depot"],
      ["lost", "returning"],
    ] as const) {
      const { parcels } = await failedOnce();
      await q("update core.parcels set status = $2 where id = $1", [parcels[0], from]);
      await expectDbError(move(as("operations"), parcels[0]!, from, to), /move refused/i);
    }
  });

  it("roles: SC, Dir, Cpt, Cai and the driver are refused (not found), nothing written; DR10 roles pass", async () => {
    const { order, parcels } = await failedOnce();
    const before = await counts(order);
    for (const role of [
      "customer_service",
      "management",
      "accountant",
      "cashier",
      "driver",
    ] as const)
      await expectDbError(move(as(role), parcels[0]!, "delivery_failed", "at_depot"), /not found/i);
    expect(await counts(order)).toEqual(before);
  });

  it("compare-and-set: a parcel that is not in `from`, or an order that is not in `order_from`, is a conflict with nothing written", async () => {
    const { order, parcels } = await failedOnce();
    const before = await counts(order);
    await expectDbError(move(as("agent"), parcels[0]!, "lost", "at_depot"), /state conflict/i);
    await expectDbError(
      move(as("agent"), parcels[0]!, "delivery_failed", "at_depot", "confirmed", "confirmed"),
      /state conflict/i,
    );
    expect(await counts(order)).toEqual(before);
  });

  it("found: lost → at_depot by DR10 roles including Adm; a final order stays final (the order outcome is passed unchanged)", async () => {
    for (const role of ["operations", "admin"] as const) {
      const { order, parcels } = await onTheRoad();
      await q("update core.parcels set status = 'lost' where id = $1", [parcels[0]]);
      await q("update core.parcels set status = 'handed_over' where id = $1", [parcels[1]]);
      await q("update core.orders set status = 'partially_delivered' where id = $1", [order]);
      await move(
        as(role),
        parcels[0]!,
        "lost",
        "at_depot",
        "partially_delivered",
        "partially_delivered",
      );
      expect(await statusOf("parcels", parcels[0]!)).toBe("at_depot");
      expect(await statusOf("orders", order)).toBe("partially_delivered");
    }
  });

  it("a move that changes the order outcome writes the order event with the staff id (a `picked_up` order whose parcel leaves the road goes `in_transit`: the only change these moves produce)", async () => {
    const { order, parcels } = await failedOnce();
    await q("update core.orders set status = 'picked_up' where id = $1", [order]);
    await move(
      as("operations"),
      parcels[0]!,
      "delivery_failed",
      "at_depot",
      "picked_up",
      "in_transit",
    );
    expect(await statusOf("orders", order)).toBe("in_transit");
    expect(
      (
        await one(
          "select count(*)::int as n from core.status_events where order_id = $1 and subject_type = 'order' and to_status = 'in_transit' and actor_id = $2",
          [order, staffIds.operations],
        )
      ).n,
    ).toBe(1);
  });
});

describe("GH-26 R3 R502 B5: the reason of an event, from the one list of the domain", () => {
  let orderForEvents: string;
  beforeAll(async () => {
    orderForEvents = await newOrder();
  });
  const insert = (cols: Record<string, unknown>) => {
    const row: Record<string, unknown> = {
      event_id: randomUUID(),
      subject_type: "parcel",
      subject_id: randomUUID(),
      to_status: "delivery_failed",
      ...cols,
    };
    const names = Object.keys(row);
    return q(
      `insert into core.status_events (order_id, ${names.join(", ")}) values ($1, ${names.map((_, i) => `$${i + 2}`).join(", ")})`,
      [orderForEvents, ...names.map((n) => row[n])],
    );
  };

  it("R3: the CHECK on status_events.reason_code (read from pg_constraint) equals FAILURE_REASONS of the domain: one list, GOFAST's five (reponses-gofast.md:50)", async () => {
    const rows = (
      await q(
        `select pg_get_constraintdef(oid) as def from pg_constraint where conrelid = 'core.status_events'::regclass and contype = 'c' and pg_get_constraintdef(oid) ~ $1`,
        // PostgreSQL prints an IN list as `= ANY (ARRAY[...])`; a whole-word match, so the `IS DISTINCT FROM` of reason_other is not taken.
        [String.raw`\mreason_code\M = ANY\M`],
      )
    ).rows as { def: string }[];
    expect(rows).toHaveLength(1);
    const values = [...rows[0]!.def.matchAll(/'([A-Za-z_]+)'/g)].map((m) => m[1]!);
    expect([...values].sort()).toEqual([...FAILURE_REASONS].sort());
    expect(FAILURE_REASONS).toEqual([
      "recipientAbsent",
      "phoneUnreachable",
      "recipientRefused",
      "addressIncorrect",
      "other",
    ]);
  });

  it("a code of the list is accepted with or without a note; a code that is not in the list is refused", async () => {
    for (const code of FAILURE_REASONS.filter((c) => c !== "other")) {
      await insert({ reason_code: code });
      await insert({ reason_code: code, reason_note: "précision" });
    }
    await expectDbError(insert({ reason_code: "weird" }), /reason_code/);
    await expectDbError(insert({ reason_code: "" }), /reason_code/);
    await expectDbError(insert({ reason_code: "Other" }), /reason_code/);
  });

  it("`other` needs a note (R502: autre, commentaire obligatoire); with a note it passes", async () => {
    await expectDbError(insert({ reason_code: "other" }), /status_events_reason_other/);
    await expectDbError(
      insert({ reason_code: "other", reason_note: null }),
      /status_events_reason_other/,
    );
    await insert({ reason_code: "other", reason_note: "le portail est muré" });
  });

  it("a NULL code means free text, no list: a note alone is accepted; an empty note is refused (RV-23)", async () => {
    await insert({ reason_note: "texte libre" });
    await insert({}); // no reason at all, for a status that needs none
    await expectDbError(insert({ reason_note: "" }), /status_events_reason_note/);
    await expectDbError(
      insert({ reason_code: "recipientAbsent", reason_note: "" }),
      /status_events_reason_note/,
    );
  });

  it("B5: a move to returning or lost carries a code or a note, for any writer; any other status does not need one", async () => {
    for (const to of ["returning", "lost"]) {
      await expectDbError(insert({ to_status: to }), /status_events_reason_required/);
      await insert({ to_status: to, reason_note: "raison" });
      await insert({ to_status: to, reason_code: "recipientRefused" });
    }
    for (const to of ["at_depot", "delivered", "canceled", "in_transit"])
      await insert({ to_status: to });
  });

  it("the app login can neither read nor write the reason columns (R405: the note never reaches tracking or the recipient link)", async () => {
    for (const col of ["reason_note", "reason_code"])
      await expectDbError(
        open().withActor(as("operations"), (tx) =>
          tx.execute(sql.raw(`select ${col} from core.status_events limit 1`)),
        ),
        /permission denied/i,
      );
    await expectDbError(
      open().withActor(as("operations"), (tx) =>
        tx.execute(
          sql`insert into core.status_events (order_id, subject_type, subject_id, to_status, reason_note) values (${orderForEvents}::uuid, 'parcel', ${randomUUID()}::uuid, 'x', 'n')`,
        ),
      ),
      /permission denied/i,
    );
  });

  it("return: move_parcel to `returning` needs a reason (refused without or with an empty one, nothing written) and stores it on the event; retry and found need none", async () => {
    for (const from of ["delivery_failed", "at_depot"]) {
      const { order, parcels } = await onTheRoad();
      await q("update core.parcels set status = $2 where id = $1", [parcels[0], from]);
      const mv = (reason: string | null) =>
        open().withActor(as("operations"), (tx) =>
          tx.execute(
            sql`select core.move_parcel(${parcels[0]!}::uuid, ${from}, 'returning', 'in_transit', 'in_transit', ${reason}, ${AT}::timestamptz) as r`,
          ),
        );
      const before = await counts(order);
      await expectDbError(mv(null), /reason/i);
      await expectDbError(mv(""), /reason/i);
      expect(await counts(order)).toEqual(before);
      await mv("retour demandé par l'expéditeur");
      expect(await statusOf("parcels", parcels[0]!)).toBe("returning");
      expect(
        await one(
          "select reason_code, reason_note from core.status_events where subject_id = $1 and to_status = 'returning'",
          [parcels[0]],
        ),
      ).toEqual({ reason_code: null, reason_note: "retour demandé par l'expéditeur" });
    }
    const road = await onTheRoad();
    await q("update core.parcels set status = 'delivery_failed', attempts = 1 where id = $1", [
      road.parcels[0],
    ]);
    await open().withActor(as("agent"), (tx) =>
      tx.execute(
        sql`select core.move_parcel(${road.parcels[0]!}::uuid, 'delivery_failed', 'at_depot', 'in_transit', 'in_transit', null, ${AT}::timestamptz)`,
      ),
    );
    expect(
      await one(
        "select reason_code, reason_note from core.status_events where subject_id = $1 and to_status = 'at_depot'",
        [road.parcels[0]],
      ),
    ).toEqual({ reason_code: null, reason_note: null });
  });

  it("the validation of a loss writes the declaration's reason on the parcel event and on the order event, so the B5 CHECK holds", async () => {
    const { order, parcels } = await onTheRoad();
    await q("update core.parcels set status = 'lost' where id = $1", [parcels[1]]);
    const id = await declare(as("agent"), parcels[0]!, "in_transit", "colis écrasé");
    await validate(asSecondOps(), id, "in_transit", "in_transit", "lost");
    const notes = (
      await q(
        "select subject_type, reason_note from core.status_events where order_id = $1 and to_status = 'lost' order by subject_type",
        [order],
      )
    ).rows;
    expect(notes).toEqual([
      { subject_type: "order", reason_note: "colis écrasé" },
      { subject_type: "parcel", reason_note: "colis écrasé" },
    ]);
  });
});

describe("GH-26 R4 B1 DR08: assign and unassign a pickup mission (database)", () => {
  /** A confirmed order with no mission. */
  async function confirmed(): Promise<string> {
    const order = await newOrder();
    await q(
      "update core.orders set status = 'confirmed', departure_zone_id = (select id from core.zones where active order by name limit 1) where id = $1",
      [order],
    );
    return order;
  }
  const assign = (
    a: Actor,
    order: string,
    driver = staffIds.driver,
    orderStatus = "confirmed",
    via = "app",
    note: string | null = null,
  ) =>
    open().withActor(a, async (tx) => {
      const r = await tx.execute(
        sql`select core.assign_mission(${order}::uuid, ${driver}::uuid, ${orderStatus}, ${via}, ${note}, ${AT}::timestamptz) as r`,
      );
      return (r.rows as { r: Record<string, string> }[])[0]!.r;
    });
  const unassign = (
    a: Actor,
    mission: string,
    from: string,
    orderFrom: string,
    orderTo: string,
    reason: string,
    note: string | null = null,
  ) =>
    open().withActor(a, async (tx) => {
      const r = await tx.execute(
        sql`select core.unassign_mission(${mission}::uuid, ${from}, ${orderFrom}, ${orderTo}, ${reason}, ${note}, ${AT}::timestamptz) as r`,
      );
      return (r.rows as { r: Record<string, string> }[])[0]!.r;
    });
  const missionsOf = async (order: string) =>
    (
      await q(
        "select id, driver_id, kind, status, end_reason, finished_at from core.missions where order_id = $1 order by created_at",
        [order],
      )
    ).rows;
  const eventsOf = async (order: string, type: string) =>
    (
      await q(
        "select from_status, to_status, actor_id from core.status_events where order_id = $1 and subject_type = $2 order by seq",
        [order, type],
      )
    ).rows;
  /** A confirmed or assigned order with one active pickup mission in `status`, written as the accept of a driver would leave it. */
  async function withMission(status: "proposed" | "accepted" | "arrived") {
    const order = await confirmed();
    const m = await assign(as("operations"), order);
    if (status !== "proposed") {
      // the CHECKs of 0033: an accepted or arrived mission has its acceptance time (before the arrival)
      await q(
        "update core.missions set status = $2, accepted_at = $4, arrived_at = $3 where id = $1",
        [m.mission_id, status, status === "arrived" ? AT : null, "2026-12-30T09:00:00Z"],
      );
      await q("update core.orders set status = 'assigned' where id = $1", [order]);
    }
    return { order, mission: m.mission_id! };
  }

  it("DR08: Ops, Log and Adm may assign; the other roles are answered `order not found`; nothing is written", async () => {
    for (const role of BACKOFFICE_ROLES) {
      const order = await confirmed();
      const call = assign(as(role), order);
      if (rightOf(role, "DR08") !== "–") {
        const m = await call;
        expect([role, m.status]).toEqual([role, "proposed"]);
      } else {
        await expectDbError(call, /order not found/);
        expect(await missionsOf(order)).toEqual([]);
      }
    }
    for (const role of ["driver"] as const)
      await expectDbError(assign(as(role), await confirmed()), /order not found/);
  });

  it("assign: one `proposed` pickup mission for the driver, an event with the staff id, the order stays `confirmed`, expires_at = offered_at + 120 s (G-32, R303)", async () => {
    const order = await confirmed();
    const m = await assign(as("logistics"), order);
    expect(m).toMatchObject({ order_id: order, driver_id: staffIds.driver, status: "proposed" });
    expect(await missionsOf(order)).toEqual([
      expect.objectContaining({
        id: m.mission_id,
        driver_id: staffIds.driver,
        kind: "pickup",
        status: "proposed",
        end_reason: null,
      }),
    ]);
    const times = await one(
      "select (expires_at - offered_at) = interval '120 seconds' as ok, expires_at from core.missions where id = $1",
      [m.mission_id],
    );
    expect(times.ok).toBe(true);
    expect(new Date(String(m.expires_at)).getTime()).toBe(new Date(times.expires_at).getTime());
    expect(await eventsOf(order, "mission")).toEqual([
      { from_status: null, to_status: "proposed", actor_id: staffIds.logistics },
    ]);
    expect(await statusOf("orders", order)).toBe("confirmed");
  });

  it("assign refuses a person who is not an active driver account (22023, nothing written), and an order that is not `confirmed` (40001)", async () => {
    const order = await confirmed();
    const closed = randomUUID();
    await q(
      "insert into core.accounts (id, kind, role, full_name) values ($1, 'staff', 'driver', 'Gone')",
      [closed],
    );
    await q(
      "update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, email = null where id = $1",
      [closed],
    );
    for (const who of [staffIds.agent, ids.userA, closed, randomUUID()])
      await expectDbError(assign(as("operations"), order, who), /driver not eligible/);
    expect(await missionsOf(order)).toEqual([]);
    for (const status of ["received", "assigned", "in_transit", "canceled", "pickup_failed"]) {
      const o = await newOrder();
      await q("update core.orders set status = $2 where id = $1", [o, status]);
      await expectDbError(assign(as("operations"), o, staffIds.driver, status), /state conflict/);
      expect(await missionsOf(o)).toEqual([]);
    }
    // the expected status is compared too
    await expectDbError(
      assign(as("operations"), order, staffIds.driver, "received"),
      /state conflict/,
    );
  });

  it("B1: a second assign on an order with an active mission is refused, under the lock (40001) and by the unique index (23505); an ended mission does not count", async () => {
    const order = await confirmed();
    await assign(as("operations"), order);
    await expectDbError(assign(as("operations"), order), /state conflict|already assigned/);
    await expectDbError(
      q(
        "insert into core.missions (order_id, driver_id, kind, status, accepted_at) values ($1, $2, 'pickup', 'accepted', now())",
        [order, staffIds.driver],
      ),
      /missions_one_active_pickup/,
    );
    // a delivery mission is another kind, refused and expired and ended ones are not active
    for (const [status, reason] of [
      ["refused", null],
      ["expired", null],
      ["finished", "driverRemoved"],
      ["finished", "withdrawn"],
      ["finished", "pickupFailed"],
    ] as const)
      await q(
        "insert into core.missions (order_id, driver_id, kind, status, end_reason, refusal_reason) values ($1, $2, 'pickup', $3, $4, case when $3::text = 'refused' then 'indisponible' end)",
        [order, staffIds.driver, status, reason],
      );
    await q(
      "insert into core.missions (order_id, driver_id, kind, status) values ($1, $2, 'delivery', 'proposed')",
      [order, staffIds.driver],
    );
    expect(await q("select 1 from core.missions where order_id = $1", [order])).toHaveProperty(
      "rowCount",
      7,
    );
  });

  it("B1: two connections assigning the same order at once, both orders: exactly one mission, the other gets a state conflict (never a 500-class error)", async () => {
    for (const swap of [false, true]) {
      const order = await confirmed();
      const calls = [assign(as("operations"), order), assign(as("logistics"), order)];
      const res = await Promise.allSettled(swap ? calls.reverse() : calls);
      expect(res.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
      const lost = res.find((r) => r.status === "rejected") as PromiseRejectedResult;
      await expectDbError(Promise.reject(lost.reason), /state conflict|already assigned/);
      expect(await missionsOf(order)).toHaveLength(1);
      expect(await eventsOf(order, "mission")).toHaveLength(1);
    }
  });

  it("unassign a `proposed` mission: it finishes as `withdrawn`, the order stays `confirmed`, one event for the mission, none for the order", async () => {
    const { order, mission } = await withMission("proposed");
    const r = await unassign(
      as("operations"),
      mission,
      "proposed",
      "confirmed",
      "confirmed",
      "withdrawn",
    );
    expect(r).toMatchObject({ mission_id: mission, status: "finished", end_reason: "withdrawn" });
    expect(await missionsOf(order)).toEqual([
      expect.objectContaining({ status: "finished", end_reason: "withdrawn" }),
    ]);
    expect((await missionsOf(order))[0].finished_at).toEqual(new Date(AT));
    expect(await eventsOf(order, "mission")).toEqual([
      { from_status: null, to_status: "proposed", actor_id: staffIds.operations },
      { from_status: "proposed", to_status: "finished", actor_id: staffIds.operations },
    ]);
    expect(await eventsOf(order, "order")).toEqual([]);
    expect(await statusOf("orders", order)).toBe("confirmed");
    // the order can be assigned again
    await assign(as("operations"), order);
  });

  it("unassign an `accepted` or `arrived` mission: `driverRemoved`, the order goes `assigned` to `confirmed`, two events with the staff id", async () => {
    for (const from of ["accepted", "arrived"] as const) {
      const { order, mission } = await withMission(from);
      await unassign(as("admin"), mission, from, "assigned", "confirmed", "driverRemoved");
      expect(await missionsOf(order)).toEqual([
        expect.objectContaining({ status: "finished", end_reason: "driverRemoved" }),
      ]);
      expect(await statusOf("orders", order)).toBe("confirmed");
      expect(await eventsOf(order, "order")).toEqual([
        { from_status: "assigned", to_status: "confirmed", actor_id: staffIds.admin },
      ]);
    }
  });

  it("unassign: the stale `from`, the stale order, a reason that does not fit the state, a final mission, an unknown mission and a role without DR08 are refused; nothing changes", async () => {
    const { order, mission } = await withMission("accepted");
    const before = await counts(order);
    const bad: [string, string, string, string, RegExp][] = [
      ["proposed", "assigned", "confirmed", "driverRemoved", /state conflict/],
      ["accepted", "confirmed", "confirmed", "driverRemoved", /state conflict/],
      ["accepted", "assigned", "confirmed", "withdrawn", /reason/],
      ["accepted", "assigned", "assigned", "driverRemoved", /move refused/],
      ["accepted", "assigned", "confirmed", "orderCanceled", /reason/],
    ];
    for (const [from, oFrom, oTo, reason, re] of bad)
      await expectDbError(unassign(as("operations"), mission, from, oFrom, oTo, reason), re);
    for (const role of BACKOFFICE_ROLES.filter((r) => rightOf(r, "DR08") === "–"))
      await expectDbError(
        unassign(as(role), mission, "accepted", "assigned", "confirmed", "driverRemoved"),
        /order not found/,
      );
    await expectDbError(
      unassign(as("operations"), randomUUID(), "proposed", "confirmed", "confirmed", "withdrawn"),
      /not found/,
    );
    expect(await counts(order)).toEqual(before);
    expect(await missionsOf(order)).toEqual([expect.objectContaining({ status: "accepted" })]);
    // a mission already ended is not ended again
    await unassign(as("operations"), mission, "accepted", "assigned", "confirmed", "driverRemoved");
    await expectDbError(
      unassign(as("operations"), mission, "accepted", "assigned", "confirmed", "driverRemoved"),
      /state conflict/,
    );
  });

  it("B2 R3: unassign stores the staff note on the mission event and on the order event; no note is NULL", async () => {
    const { order, mission } = await withMission("accepted");
    await unassign(
      as("operations"),
      mission,
      "accepted",
      "assigned",
      "confirmed",
      "driverRemoved",
      "panne",
    );
    expect(
      (
        await q(
          "select subject_type, reason_note from core.status_events where order_id = $1 and from_status is not null order by subject_type",
          [order],
        )
      ).rows,
    ).toEqual([
      { subject_type: "mission", reason_note: "panne" },
      { subject_type: "order", reason_note: "panne" },
    ]);
    const p = await withMission("proposed");
    await unassign(as("operations"), p.mission, "proposed", "confirmed", "confirmed", "withdrawn");
    expect(
      await one(
        "select reason_note from core.status_events where order_id = $1 and to_status = 'finished'",
        [p.order],
      ),
    ).toEqual({ reason_note: null });
  });

  it("S4 (RV-22): lock_assign holds the driver's account row FOR SHARE, so it cannot be deactivated before assign_mission reads it again", async () => {
    const order = await confirmed();
    const driver = staffIds.driver;
    const app = open();
    let deactivate: Promise<unknown> | undefined;
    await app.withActor(as("operations"), async (tx) => {
      const r = await tx.execute(
        sql`select core.lock_assign(${order}::uuid, ${driver}::uuid, ${AT}::timestamptz) as r`,
      );
      expect((r.rows as { r: { driver_eligible: boolean } }[])[0]!.r.driver_eligible).toBe(true);
      // another session tries to deactivate the driver now: it must wait for this transaction (lock_timeout short)
      deactivate = (async () => {
        const c = new pg.Client({ connectionString: db.url("postgres") });
        await c.connect();
        try {
          await c.query("set lock_timeout = '300ms'");
          // any write of the row waits for FOR SHARE, as a deactivation would (a real close also erases the identity: CHECK)
          await c.query("update core.accounts set updated_at = now() where id = $1", [driver]);
        } finally {
          await c.end();
        }
      })();
      await expect(deactivate).rejects.toMatchObject({ code: "55P03" });
    });
    expect((await one("select status from core.accounts where id = $1", [driver])).status).toBe(
      "active",
    );
  });
  it("unassign of an arrived driver: the pickup arrival no longer counts, so lock_order reports no arrival (the cancel fee goes back to free: PROVISIONAL)", async () => {
    const { order, mission } = await withMission("arrived");
    const arrivedBefore = await open().withActor(as("operations"), async (tx) => {
      const r = await tx.execute(sql`select core.lock_order(${order}::uuid, 'cancel') as r`);
      return (r.rows as { r: { pickup_arrived_at: string | null } }[])[0]!.r.pickup_arrived_at;
    });
    expect(arrivedBefore).not.toBeNull();
    await unassign(as("operations"), mission, "arrived", "assigned", "confirmed", "driverRemoved");
    const after = await open().withActor(as("operations"), async (tx) => {
      const r = await tx.execute(sql`select core.lock_order(${order}::uuid, 'cancel') as r`);
      return (r.rows as { r: { pickup_arrived_at: string | null } }[])[0]!.r.pickup_arrived_at;
    });
    expect(after).toBeNull();
  });

  it("S4: the app login can no longer insert or update a mission by itself; the end_reason CHECK holds the three old reasons and `withdrawn`", async () => {
    const order = await confirmed();
    await expectDbError(
      open().withActor(as("operations"), (tx) =>
        tx.execute(
          sql`insert into core.missions (order_id, driver_id, kind, status) values (${order}::uuid, ${staffIds.driver}::uuid, 'pickup', 'proposed')`,
        ),
      ),
      /permission denied/i,
    );
    const def = (
      await one(
        "select pg_get_constraintdef(oid) as def from pg_constraint where conrelid = 'core.missions'::regclass and contype = 'c' and pg_get_constraintdef(oid) ~ 'end_reason'",
      )
    ).def as string;
    expect([...def.matchAll(/'([A-Za-z]+)'/g)].map((m) => m[1]).sort()).toEqual(
      ["driverRemoved", "orderCanceled", "pickupFailed", "withdrawn"].sort(),
    );
  });

  // GH-290 (review round 1, S1 and B1): core.assign_mission called directly, the R302 recheck under the lock.
  describe("GH-290 R302: assign_mission refuses a driver who is not assignable, and writes nothing", () => {
    async function freshDriver(ready: Parameters<typeof readyDriver>[2] = {}): Promise<string> {
      const id = randomUUID();
      await q(
        "insert into core.accounts (id, kind, role, full_name) values ($1, 'staff', 'driver', 'Test driver R302')",
        [id],
      );
      await readyDriver(q, id, { seen: AT, ...ready });
      return id;
    }
    const nothingWritten = async (order: string) => {
      expect(await missionsOf(order)).toEqual([]);
      expect(await eventsOf(order, "mission")).toEqual([]);
      expect(await eventsOf(order, "order")).toEqual([]);
      expect((await one("select status from core.orders where id = $1", [order])).status).toBe(
        "confirmed",
      );
    };
    it("R302 S1: a driver with an expired insurance is refused with DR302 and the hint insuranceExpired", async () => {
      const driver = await freshDriver({ insuranceUntil: "2020-01-01" });
      const order = await confirmed();
      let failure: { code?: string; hint?: string } | undefined;
      try {
        await assign(as("operations"), order, driver, "confirmed", "phone");
      } catch (e) {
        for (let x: unknown = e; x; x = (x as { cause?: unknown }).cause) {
          const c = x as { code?: string; hint?: string; cause?: unknown };
          if (c.code === "DR302") failure = c;
        }
      }
      expect(failure?.code).toBe("DR302");
      expect(failure?.hint).toBe("insuranceExpired");
      await nothingWritten(order);
    });
    it("R302 S1: a driver off duty is refused with DR302 (offDuty)", async () => {
      const driver = await freshDriver({ onDuty: false });
      const order = await confirmed();
      await expectDbError(
        assign(as("operations"), order, driver, "confirmed", "app"),
        /driver not assignable: offDuty/,
      );
      await nothingWritten(order);
    });
    it("R302 S1: via other than app or phone is refused with 22023 (invalid_parameter_value)", async () => {
      const order = await confirmed();
      await expectDbError(
        assign(as("operations"), order, staffIds.driver, "confirmed", "fax"),
        /via refused: fax/,
      );
      await nothingWritten(order);
    });
    it("R302 B1: a phone assignment waits for a driver going off duty (uncommitted) and then fails with DR302 offDuty, no mission written", async () => {
      const driver = await freshDriver();
      const order = await confirmed();
      const a = open();
      const b = open();
      const driverActor: Actor = { userId: driver, accountId: driver, role: "driver" };
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let started!: () => void;
      const offStarted = new Promise<void>((r) => (started = r));
      const off = b.withActor(driverActor, async (tx) => {
        await tx.execute(sql`select * from core.set_driver_duty(false, ${AT}::timestamptz)`);
        started();
        await gate;
      });
      await offStarted;
      let settled = false;
      const assigning = a
        .withActor(as("operations"), async (tx) => {
          const r = await tx.execute(
            sql`select core.assign_mission(${order}::uuid, ${driver}::uuid, 'confirmed', 'phone', null, ${AT}::timestamptz) as r`,
          );
          return (r.rows as { r: unknown }[])[0]!.r;
        })
        .then(
          (v) => ({ ok: true as const, v }),
          (e: unknown) => ({ ok: false as const, e }),
        )
        .finally(() => (settled = true));
      await new Promise((r) => setTimeout(r, 700));
      expect(settled).toBe(false); // A is blocked on the duty row until B commits
      release();
      await off;
      const result = await assigning;
      expect(result.ok).toBe(false);
      const codes: string[] = [];
      for (let x: unknown = !result.ok ? result.e : null; x; x = (x as { cause?: unknown }).cause)
        codes.push((x as { code?: string }).code ?? "");
      expect(codes).toContain("DR302");
      await nothingWritten(order);
      expect(
        (await one("select on_duty from core.driver_duty where driver_id = $1", [driver])).on_duty,
      ).toBe(false);
    });
  });
});

describe("GH-26 R5 R501: attempts count the moves to delivery_failed, nothing else", () => {
  const attemptsOf = async (parcel: string) =>
    (await one("select attempts from core.parcels where id = $1", [parcel])).attempts as number;

  it("the first move to delivery_failed makes attempts 1; a second write that leaves it there, and a write to another column, leave it at 1", async () => {
    const { parcels } = await onTheRoad();
    const p = parcels[0]!;
    expect(await attemptsOf(p)).toBe(0);
    await q("update core.parcels set status = 'delivery_failed' where id = $1", [p]);
    expect(await attemptsOf(p)).toBe(1);
    await q("update core.parcels set status = 'delivery_failed' where id = $1", [p]);
    expect(await attemptsOf(p)).toBe(1);
    await q("update core.parcels set weight_declared_g = 1000 where id = $1", [p]);
    expect(await attemptsOf(p)).toBe(1);
    await q("update core.parcels set status = status where id = $1", [p]);
    expect(await attemptsOf(p)).toBe(1);
  });

  it("a move away (retry to the depot) leaves the count; a later failed delivery counts again (2); found does not count", async () => {
    const { parcels } = await onTheRoad();
    const p = parcels[0]!;
    await q("update core.parcels set status = 'delivery_failed' where id = $1", [p]);
    await open().withActor(as("operations"), (tx) =>
      tx.execute(
        sql`select core.move_parcel(${p}::uuid, 'delivery_failed', 'at_depot', 'in_transit', 'in_transit', null, ${AT}::timestamptz)`,
      ),
    );
    expect(await attemptsOf(p)).toBe(1);
    await q("update core.parcels set status = 'in_transit' where id = $1", [p]);
    await q("update core.parcels set status = 'delivery_failed' where id = $1", [p]);
    expect(await attemptsOf(p)).toBe(2);
    await q("update core.parcels set status = 'lost' where id = $1", [p]);
    await q("update core.parcels set status = 'at_depot' where id = $1", [p]);
    expect(await attemptsOf(p)).toBe(2);
  });

  it("only the move to delivery_failed counts: every other status change, and a parcel inserted there, leave attempts at 0; an attempts value written with the move is kept (fixtures)", async () => {
    const { order, parcels } = await onTheRoad();
    for (const to of ["at_depot", "in_transit", "returning", "lost", "handed_over", "taken"])
      await q("update core.parcels set status = $2 where id = $1", [parcels[1], to]);
    expect(await attemptsOf(parcels[1]!)).toBe(0);
    await q(
      "insert into core.parcels (order_id, size, weight_declared_g, proof_level, position, status) values ($1, 'small', 800, 'codeOrPhotoWithPosition', 3, 'delivery_failed')",
      [order],
    );
    expect(
      (await one("select attempts from core.parcels where order_id = $1 and position = 3", [order]))
        .attempts,
    ).toBe(0);
    await q("update core.parcels set status = 'delivery_failed', attempts = 2 where id = $1", [
      parcels[0],
    ]);
    expect(await attemptsOf(parcels[0]!)).toBe(2);
  });

  it("the app login still cannot write attempts: only the trigger counts", async () => {
    const { parcels } = await onTheRoad();
    await expectDbError(
      open().withActor(as("operations"), (tx) =>
        tx.execute(sql`update core.parcels set attempts = 9 where id = ${parcels[0]}::uuid`),
      ),
      /permission denied/i,
    );
  });
});

describe("GH-26 B2 R7 DR10: reschedule a failed pickup (database)", () => {
  const T0 = Date.parse(AT);
  const iso = (hours: number) => new Date(T0 + hours * 3_600_000).toISOString();
  /** An order whose pickup failed, with its stored pickup window (in the past) and, for `scheduled`, its delivery slot. */
  async function failedPickup(delivery?: { start: number; end: number }): Promise<string> {
    const order = await newOrder(delivery ? { service: "scheduled" } : {});
    await q(
      "update core.orders set status = 'pickup_failed', pickup_slot_start = $2, pickup_slot_end = $3, delivery_slot_start = $4, delivery_slot_end = $5 where id = $1",
      [
        order,
        iso(-5),
        iso(-3),
        delivery ? iso(delivery.start) : null,
        delivery ? iso(delivery.end) : null,
      ],
    );
    return order;
  }
  const resched = (
    a: Actor,
    order: string,
    start: string,
    end: string,
    from = "pickup_failed",
    note: string | null = null,
  ) =>
    open().withActor(a, async (tx) => {
      const r = await tx.execute(
        sql`select core.reschedule_order(${order}::uuid, ${from}, ${start}::timestamptz, ${end}::timestamptz, ${note}, ${AT}::timestamptz) as r`,
      );
      return (r.rows as { r: Record<string, string> }[])[0]!.r;
    });
  const rowOf = async (order: string) =>
    await one(
      "select status, pickup_slot_start, pickup_slot_end, delivery_slot_start, delivery_slot_end from core.orders where id = $1",
      [order],
    );

  it("DR10: Ops, Agt, Log and Adm may reschedule; the other roles are answered `order not found`, in lock_reschedule and in reschedule_order; nothing is written", async () => {
    for (const role of BACKOFFICE_ROLES) {
      const order = await failedPickup();
      const allowed = rightOf(role, "DR10") !== "–";
      const lock = open().withActor(as(role), (tx) =>
        tx.execute(sql`select core.lock_reschedule(${order}::uuid)`),
      );
      // The write starts only once the lock call is settled: a promise that rejects before anyone awaits it is an
      // unhandled rejection, and Vitest then fails the whole run (exit 1) even with every test green.
      const write = () => resched(as(role), order, iso(1), iso(3));
      if (allowed) {
        await lock;
        expect([role, (await write()).status]).toEqual([role, "confirmed"]);
      } else {
        await expectDbError(lock, /order not found/);
        await expectDbError(write(), /order not found/);
        expect((await rowOf(order)).status).toBe("pickup_failed");
      }
    }
  });

  it("lock_reschedule says the state, the service, the stored pickup window and the stored delivery slot", async () => {
    const order = await failedPickup({ start: 48, end: 50 });
    const f = await open().withActor(as("agent"), async (tx) => {
      const r = await tx.execute(sql`select core.lock_reschedule(${order}::uuid) as r`);
      return (r.rows as { r: Record<string, unknown> }[])[0]!.r;
    });
    expect(f).toMatchObject({ status: "pickup_failed", service: "scheduled" });
    expect(new Date(f.delivery_slot_end as string).toISOString()).toBe(iso(50));
    expect(new Date(f.delivery_slot_start as string).toISOString()).toBe(iso(48));
    expect(new Date(f.pickup_slot_end as string).toISOString()).toBe(iso(-3));
  });

  it("reschedule: the order goes `confirmed` with the new pickup window and one event with the staff id; nothing else changes", async () => {
    const order = await failedPickup({ start: 48, end: 50 });
    const before = await rowOf(order);
    const r = await resched(as("logistics"), order, iso(24), iso(26));
    expect(r).toMatchObject({ id: order, status: "confirmed" });
    const after = await rowOf(order);
    expect(after.status).toBe("confirmed");
    expect(after.pickup_slot_start).toEqual(new Date(iso(24)));
    expect(after.pickup_slot_end).toEqual(new Date(iso(26)));
    expect(after.delivery_slot_start).toEqual(before.delivery_slot_start);
    expect(after.delivery_slot_end).toEqual(before.delivery_slot_end);
    expect(
      await q(
        "select from_status, to_status, actor_id from core.status_events where order_id = $1",
        [order],
      ),
    ).toHaveProperty("rows", [
      { from_status: "pickup_failed", to_status: "confirmed", actor_id: staffIds.logistics },
    ]);
  });

  it("refused, zero rows changed: another state of the order or of `from`, a window that does not end after it starts, a window already over, a pickup that starts at or after the end of the delivery slot (R7)", async () => {
    const order = await failedPickup({ start: 48, end: 50 });
    const before = await counts(order);
    const row = await rowOf(order);
    const bad: [string, string, string, RegExp][] = [
      [iso(24), iso(24), "pickup_failed", /window/i],
      [iso(26), iso(24), "pickup_failed", /window/i],
      [iso(-2), iso(0), "pickup_failed", /window/i], // ends at `p_at`: already over
      [iso(-3), iso(-1), "pickup_failed", /window/i],
      [iso(50), iso(52), "pickup_failed", /delivery slot/i], // starts where the delivery slot ends
      [iso(51), iso(52), "pickup_failed", /delivery slot/i],
      [iso(24), iso(26), "assigned", /state conflict|move refused/],
      [iso(24), iso(26), "confirmed", /state conflict|move refused/],
    ];
    for (const [s, e, from, re] of bad)
      await expectDbError(resched(as("operations"), order, s, e, from), re);
    expect(await counts(order)).toEqual(before);
    expect(await rowOf(order)).toEqual(row);
    // one minute before the end of the delivery slot is accepted
    const start = new Date(T0 + 50 * 3_600_000 - 60_000).toISOString();
    await resched(as("operations"), order, start, iso(52));
    expect((await rowOf(order)).status).toBe("confirmed");
    // an order that is not `pickup_failed` any more is a state conflict
    await expectDbError(resched(as("operations"), order, iso(24), iso(26)), /state conflict/);
  });
});

describe("GH-26 lead review: the definers accept only the order outcomes their move can produce", () => {
  const mv = (
    parcel: string,
    from: string,
    to: string,
    orderFrom: string,
    orderTo: string,
    reason: string | null = null,
  ) =>
    open().withActor(as("operations"), (tx) =>
      tx.execute(
        sql`select core.move_parcel(${parcel}::uuid, ${from}, ${to}, ${orderFrom}, ${orderTo}, ${reason}, ${AT}::timestamptz)`,
      ),
    );

  it("move_parcel: p_order_to is the order's own state or `in_transit` (a retry, a found and a return never finish an order); `delivered`, `returned`, `lost`, `canceled`... are refused, zero rows changed", async () => {
    for (const bad of [
      "delivered",
      "partially_delivered",
      "returned",
      "lost",
      "canceled",
      "confirmed",
      "assigned",
      "weird",
    ]) {
      const { order, parcels } = await onTheRoad();
      await q("update core.parcels set status = 'delivery_failed' where id = $1", [parcels[0]]);
      const before = await counts(order);
      await expectDbError(
        mv(parcels[0]!, "delivery_failed", "at_depot", "in_transit", bad),
        /order outcome/,
      );
      await expectDbError(
        mv(parcels[0]!, "delivery_failed", "returning", "in_transit", bad, "x"),
        /order outcome/,
      );
      expect(await counts(order)).toEqual(before);
      expect(await statusOf("parcels", parcels[0]!)).toBe("delivery_failed");
      expect(await statusOf("orders", order)).toBe("in_transit");
    }
    // what a move can produce still passes: `in_transit` from a `picked_up` order
    const { order, parcels } = await onTheRoad();
    await q("update core.orders set status = 'picked_up' where id = $1", [order]);
    await q("update core.parcels set status = 'delivery_failed' where id = $1", [parcels[0]]);
    await mv(parcels[0]!, "delivery_failed", "at_depot", "picked_up", "in_transit");
    expect(await statusOf("orders", order)).toBe("in_transit");
  });

  it("validate_loss: p_order_to is the order's own state or an outcome a lost parcel can give; `delivered`, `canceled`, `confirmed`... are refused, zero rows changed, the declaration stays open", async () => {
    for (const bad of ["delivered", "canceled", "confirmed", "assigned", "received", "weird"]) {
      const { order, parcels } = await onTheRoad();
      const id = await declare(as("agent"), parcels[0]!, "in_transit", "colis écrasé");
      const before = await counts(order);
      await expectDbError(
        validate(asSecondOps(), id, "in_transit", "in_transit", bad),
        /order outcome/,
      );
      expect(await counts(order)).toEqual(before);
      expect(await statusOf("parcels", parcels[0]!)).toBe("in_transit");
      expect(
        (await one("select validated_by from core.loss_declarations where id = $1", [id]))
          .validated_by,
      ).toBeNull();
    }
  });
});

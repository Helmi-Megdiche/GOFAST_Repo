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
import { expectDbError, seedMerchants, startTestDb, type TestDb } from "./harness.ts";

// GH-26 (26a): migration 0017 at the database level, ruling by ruling (PLAN-PR-26.md, section 4; supervisor review 7518706371).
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
});
afterAll(async () => {
  await Promise.all(opened.map((d) => d.close()));
  await db?.stop();
});

describe("GH-26 R8 S2: 0017 re-creates assert_order_actor from 0016 and adds core.order_mode_allows", () => {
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

  it("a move that changes the order outcome writes the order event with the staff id", async () => {
    const { order, parcels } = await failedOnce();
    await q("update core.orders set status = 'in_transit' where id = $1", [order]);
    await move(
      as("operations"),
      parcels[0]!,
      "delivery_failed",
      "at_depot",
      "in_transit",
      "picked_up",
    );
    expect(await statusOf("orders", order)).toBe("picked_up");
    expect(
      (
        await one(
          "select count(*)::int as n from core.status_events where order_id = $1 and subject_type = 'order' and to_status = 'picked_up' and actor_id = $2",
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
        [String.raw`\mreason_code\M.*(IN|ANY)`],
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

import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BACKOFFICE_ROLES, rightOf, type BackofficeRole, type RightRow } from "@fastgo/domain";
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

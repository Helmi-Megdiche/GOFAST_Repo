import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CASH_CEILING_B2B_MILLIMES } from "@fastgo/domain";
import { Db } from "../db/index.ts";
import type { Actor } from "../http/session.ts";
import { asApp } from "./cash-seed.ts";
import { codMerchant, codParcel, monthlyInvoice } from "./cod-seed.ts";
import { expectDbError, seedMerchants, seedQuote, startTestDb, type TestDb } from "./harness.ts";

// GH-187 (PRO-04): migration 0023 at the database level. The trigger that refuses COD on an order with no company or on an order
// that is no longer `received` (the last line behind the service, RV-22), the CHECK that ties COD to the strongest proof level,
// the COD amount frozen for the app login (no UPDATE grant, RV-21) and the B2B cash ceiling setting. HTTP: the GH-187 part of
// orders.api.int.test.ts.

let db: TestDb;
let ids: Awaited<ReturnType<typeof seedMerchants>>;
let zoneA: string;
let zoneB: string;
let individual: string;
const opened: Db[] = [];
const open = (url: string) => {
  const d = new Db(url, 2);
  opened.push(d);
  return d;
};
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);
const LINES = [{ kind: "base", unit_millimes: 5000, count: 1, millimes: 5000 }];

let seq = 0;
/** An order as the API makes it, owned by company A (merchant) or by the individual account. Superuser: no RLS in the way. */
async function insertOrder(owner: "company" | "individual"): Promise<string> {
  seq += 1;
  const id = randomUUID();
  const recipient = randomUUID();
  const [col, ownerId] =
    owner === "company" ? ["owner_company_id", ids.companyA] : ["owner_account_id", individual];
  await q(
    `insert into core.recipients (id, ${col}, name, phone_e164) values ($1, $2, 'Destinataire Test', '+21620000099')`,
    [recipient, ownerId],
  );
  const address = (
    await q(`insert into core.addresses (${col}, line) values ($1, 'Rue Test') returning id`, [
      ownerId,
    ])
  ).rows[0].id as string;
  await q(
    `insert into core.orders (id, tracking_number, ${col}, created_by, service, payment_mode, freight_payer, total_millimes,
       pickup_address_id, recipient_id, quote_id, lines, null_lines, price_list_valid_from, departure_zone_id, arrival_zone_id,
       sender_name, sender_phone, pickup_slot_start, pickup_slot_end, content, terms_accepted_at)
     values ($1, $2, $3, $4, 'standard', 'cashPickup', 'sender', 5000, $5, $6, $10, $7::jsonb, array[]::text[],
       now(), $8, $9, 'Expéditeur Test', '+21620000098', now(), now() + interval '2 hours', 'Documents', now())`,
    [
      id,
      `FG-C${String(seq).padStart(3, "0")}-0187`,
      ownerId,
      owner === "company" ? ids.userA : individual,
      address,
      recipient,
      JSON.stringify(LINES),
      zoneA,
      zoneB,
      await seedQuote(db),
    ],
  );
  return id;
}
const STRONGEST = "codeOrAgentPhoneWithSignatureAndPhoto";
const WEAKER = ["codeOrPhotoWithPosition", "codeOrSignatureAndPhoto"] as const;
const parcel = (order: string, cod: number, position = 1, proofLevel: string = STRONGEST) =>
  q(
    `insert into core.parcels (order_id, position, size, weight_declared_g, proof_level, cod_millimes)
     values ($1, $2, 'small', 1000, $4, $3) returning id`,
    [order, position, cod, proofLevel],
  );
let agentId: string | undefined;
async function agent(): Promise<Actor> {
  agentId ??= (
    await q(
      `insert into core.accounts (kind, role, full_name) values ('staff', 'agent', 'Agent Test') returning id`,
    )
  ).rows[0].id as string;
  return { userId: agentId, accountId: agentId, role: "agent" };
}

beforeAll(async () => {
  db = await startTestDb();
  ids = await seedMerchants(db);
  const zones = (await q("select id from core.zones where active order by name limit 2")).rows as {
    id: string;
  }[];
  zoneA = zones[0]!.id;
  zoneB = zones[1]!.id;
  individual = (
    await q(
      `insert into core.accounts (kind, role, full_name, phone_e164) values ('customer', 'individual', 'Client Test', '+21620187001') returning id`,
    )
  ).rows[0].id as string;
});
afterAll(async () => {
  await Promise.all(opened.map((d) => d.close()));
  await db?.stop();
});

describe("GH-187 RV-22 RV-23: parcels_cod_merchant_only refuses COD on an order with no company", () => {
  it("COD above 0 on an individual order (owner_company_id NULL) is refused, even for the superuser; 0 passes", async () => {
    const order = await insertOrder("individual");
    await expectDbError(parcel(order, 1), /COD only on a merchant order/);
    await parcel(order, 0);
    expect(
      (await q("select cod_millimes from core.parcels where order_id = $1", [order])).rows,
    ).toEqual([{ cod_millimes: "0" }]);
  });

  it("COD on a merchant (company) order is accepted", async () => {
    const order = await insertOrder("company");
    await parcel(order, 400_000);
    expect(
      (await q("select cod_millimes from core.parcels where order_id = $1", [order])).rows,
    ).toEqual([{ cod_millimes: "400000" }]);
  });

  it("an update that puts COD on a parcel of an individual order is refused too (the migrator or a definer, not only an insert)", async () => {
    const order = await insertOrder("individual");
    const id = (await parcel(order, 0)).rows[0].id as string;
    await expectDbError(
      q("update core.parcels set cod_millimes = 5 where id = $1", [id]),
      /COD only on a merchant order/,
    );
    // moving a COD parcel to an individual order is refused as well (parcels_freeze also refuses a move; either one)
    const company = await insertOrder("company");
    const cod = (await parcel(company, 7)).rows[0].id as string;
    await expectDbError(
      q("update core.parcels set order_id = $1 where id = $2", [order, cod]),
      /COD only on a merchant order|stays on its order/,
    );
  });

  it("the merchant login (fastgo_app) inserts a COD parcel on its company's order; on an individual order the trigger refuses it", async () => {
    const app = open(db.url("fastgo_app"));
    const merchant: Actor = { userId: ids.userA, accountId: ids.companyA, role: "merchant" };
    const order = await insertOrder("company");
    await app.withActor(merchant, (tx) =>
      tx.execute(
        sql`insert into core.parcels (order_id, position, size, weight_declared_g, proof_level, cod_millimes)
            values (${order}::uuid, 1, 'small', 1000, 'codeOrAgentPhoneWithSignatureAndPhoto', 300000)`,
      ),
    );
    const own = await insertOrder("individual");
    const me: Actor = { userId: individual, accountId: individual, role: "individual" };
    await expectDbError(
      app.withActor(me, (tx) =>
        tx.execute(
          sql`insert into core.parcels (order_id, position, size, weight_declared_g, proof_level, cod_millimes)
              values (${own}::uuid, 1, 'small', 1000, 'codeOrAgentPhoneWithSignatureAndPhoto', 300000)`,
        ),
      ),
      /COD only on a merchant order/,
    );
  });
});

describe("GH-187 RV-21: cod_millimes is frozen at order time for the app login", () => {
  it("fastgo_app has no UPDATE right on cod_millimes (column or table)", async () => {
    const r = await q(
      `select has_column_privilege('fastgo_app', 'core.parcels', 'cod_millimes', 'UPDATE') as col,
              has_table_privilege('fastgo_app', 'core.parcels', 'UPDATE') as tab`,
    );
    expect(r.rows[0]).toEqual({ col: false, tab: false });
  });

  it("staff who may move parcels (agent) and the merchant cannot change it: refused, and the row is unchanged", async () => {
    const app = open(db.url("fastgo_app"));
    const order = await insertOrder("company");
    const id = (await parcel(order, 400_000)).rows[0].id as string;
    const agent = (
      await q(
        `insert into core.accounts (kind, role, full_name) values ('staff', 'agent', 'Staff Test') returning id`,
      )
    ).rows[0].id as string;
    const who: Actor[] = [
      { userId: agent, accountId: agent, role: "agent" },
      { userId: ids.userA, accountId: ids.companyA, role: "merchant" },
    ];
    for (const actor of who)
      await expectDbError(
        app.withActor(actor, (tx) =>
          tx.execute(sql`update core.parcels set cod_millimes = 1 where id = ${id}::uuid`),
        ),
        /permission denied/i,
      );
    expect((await q("select cod_millimes from core.parcels where id = $1", [id])).rows[0]).toEqual({
      cod_millimes: "400000",
    });
  });
});

describe("GH-187 S2: a COD parcel is inserted only while its order is `received` (COD is set at order time)", () => {
  it("staff (agent) insert a COD parcel on a `confirmed` merchant order: refused; a 0 parcel on it still passes", async () => {
    const app = open(db.url("fastgo_app"));
    const actor = await agent();
    const order = await insertOrder("company");
    await q("update core.orders set status = 'confirmed' where id = $1", [order]);
    const insert = (cod: number) =>
      app.withActor(actor, (tx) =>
        tx.execute(
          sql`insert into core.parcels (order_id, position, size, weight_declared_g, proof_level, cod_millimes)
              values (${order}::uuid, 1, 'small', 1000, 'codeOrAgentPhoneWithSignatureAndPhoto', ${cod})`,
        ),
      );
    await expectDbError(insert(300_000), /COD only on an order that is still received/);
    await insert(0);
    expect(
      (await q("select cod_millimes from core.parcels where order_id = $1", [order])).rows,
    ).toEqual([{ cod_millimes: "0" }]);
  });

  it("the superuser too, for every status after `received`", async () => {
    for (const status of ["confirmed", "assigned", "in_transit", "delivered"]) {
      const order = await insertOrder("company");
      await q("update core.orders set status = $2 where id = $1", [order, status]);
      await expectDbError(parcel(order, 1), /COD only on an order that is still received/);
    }
  });
});

describe("GH-187 S3: parcels_cod_proof_level, a COD parcel has the strongest proof level", () => {
  it("a COD parcel with a weaker level is refused on insert, for each weaker level; the same level with no COD passes", async () => {
    for (const level of WEAKER) {
      const order = await insertOrder("company");
      await expectDbError(parcel(order, 1, 1, level), /parcels_cod_proof_level/);
      await parcel(order, 0, 1, level);
    }
  });

  it("staff (agent) cannot lower proof_level of a COD parcel: refused, row unchanged; on a parcel with no COD the update works", async () => {
    const app = open(db.url("fastgo_app"));
    const actor = await agent();
    const order = await insertOrder("company");
    const cod = (await parcel(order, 400_000)).rows[0].id as string;
    const plain = (await parcel(order, 0, 2)).rows[0].id as string;
    for (const level of WEAKER)
      await expectDbError(
        app.withActor(actor, (tx) =>
          tx.execute(sql`update core.parcels set proof_level = ${level} where id = ${cod}::uuid`),
        ),
        /parcels_cod_proof_level/,
      );
    expect((await q("select proof_level from core.parcels where id = $1", [cod])).rows[0]).toEqual({
      proof_level: STRONGEST,
    });
    await app.withActor(actor, (tx) =>
      tx.execute(sql`update core.parcels set proof_level = ${WEAKER[0]} where id = ${plain}::uuid`),
    );
    expect(
      (await q("select proof_level from core.parcels where id = $1", [plain])).rows[0],
    ).toEqual({ proof_level: WEAKER[0] });
  });
});

describe("GH-187 B1: the B2B cash ceiling is an admin setting in core.pricing_settings", () => {
  it("defaults to the domain's documented value (1 000 DT), refuses a negative or NULL value, and the app reads it but cannot write it", async () => {
    expect(
      (await q("select cash_ceiling_b2b_millimes from core.pricing_settings")).rows[0],
    ).toEqual({ cash_ceiling_b2b_millimes: String(CASH_CEILING_B2B_MILLIMES) });
    await expectDbError(
      q("update core.pricing_settings set cash_ceiling_b2b_millimes = -1"),
      /violates check/,
    );
    await expectDbError(
      q("update core.pricing_settings set cash_ceiling_b2b_millimes = null"),
      /cash_ceiling_b2b_millimes/,
    );
    const app = open(db.url("fastgo_app"));
    const r = await app.withNoActor((tx) =>
      tx.execute(sql`select cash_ceiling_b2b_millimes from core.pricing_settings`),
    );
    expect(Number(r.rows[0]!.cash_ceiling_b2b_millimes)).toBe(1_000_000);
    await expectDbError(
      app.withNoActor((tx) =>
        tx.execute(sql`update core.pricing_settings set cash_ceiling_b2b_millimes = 1`),
      ),
      /permission denied/,
    );
  });
});

// GH-600 (ruling H5): the second line behind the service. A `user` of a company reads none of its money rows.
describe("EX09 EX11 GH-600: the money tables show a company's rows to its admins only", () => {
  const TABLES = [
    "invoices",
    "invoice_lines",
    "payments",
    "credit_notes",
    "cod_payouts",
    "cod_payout_lines",
    "cod_payout_deductions",
  ] as const;

  it("EX09 EX11: as fastgo_app, an `admin` sees the company's rows in every money table; a `user`, a lowered and a removed admin see none", async () => {
    const m = await codMerchant(db, { offsets: true });
    const sold = await codParcel(db, m, { cod: 50_000 });
    const due = await monthlyInvoice(db, m, { total: 1000, dueOn: "2025-12-31" });
    const id = (r: { rows: unknown[] }) => (r.rows[0] as { id: string }).id;
    const staff = async (role: string) =>
      id(
        await q(
          "insert into core.accounts (kind, role, full_name) values ('staff', $1, 'Agent Test') returning id",
          [role],
        ),
      );
    const accountant = await staff("accountant");
    await asApp(
      db,
      { user: accountant, role: "accountant" },
      "select gestion.create_cod_payout($1, date '2026-12-22', timestamptz '2026-12-22T09:00:00Z')",
      [m.company],
    );
    await q(
      `insert into gestion.invoice_lines (invoice_id, order_id, tracking_number, kind, service, net_millimes)
       values ($1, $2, $3, 'freight', 'standard', 1000)`,
      [due.id, sold.order, sold.tracking],
    );
    await q(
      `insert into gestion.payments (invoice_id, amount_millimes, method, reference, paid_on, source, entered_by, entered_at)
       values ($1, 1, 'cash', 'R-FAKE-600', '2026-12-22', 'manual', $2, '2026-12-22T10:00:00Z')`,
      [due.id, accountant],
    );
    const other = await staff("admin");
    const issuer = await staff("management");
    await db.superClient.query("begin");
    await q("set local session_replication_role = replica");
    await q(
      `insert into gestion.credit_notes (invoice_id, total_millimes, reason, status, proposed_by, proposed_at,
         approved_by, approved_at, issued_by, issued_at, number)
       values ($1, 1, 'motif', 'issued', $2, now(), $3, now(), $4, now(), 'AV-2026-0000600')`,
      [due.id, other, accountant, issuer],
    );
    await db.superClient.query("commit");

    const colleague = async (role: "admin" | "user") => {
      const account = id(
        await q(
          "insert into core.accounts (kind, role, full_name) values ('merchant', 'merchant', 'Membre Test') returning id",
        ),
      );
      await q(
        "insert into core.company_members (company_id, account_id, role) values ($1, $2, $3)",
        [m.company, account, role],
      );
      return account;
    };
    const seen = async (user: string) => {
      const out: Record<string, number> = {};
      for (const table of TABLES)
        out[table] = (
          await asApp(
            db,
            { user, company: m.company, role: "merchant" },
            `select 1 from gestion.${table}`,
          )
        ).length;
      return out;
    };
    const none = Object.fromEntries(TABLES.map((t) => [t, 0]));
    const some = await seen(m.member);
    for (const table of TABLES) expect(some[table], table).toBeGreaterThan(0);
    expect(await seen(await colleague("admin"))).toEqual(some);
    expect(await seen(await colleague("user"))).toEqual(none);
    const lowered = await colleague("admin");
    await q("update core.company_members set role = 'user' where account_id = $1", [lowered]);
    expect(await seen(lowered)).toEqual(none);
    const removed = await colleague("admin");
    await q("update core.company_members set removed_at = now() where account_id = $1", [removed]);
    expect(await seen(removed)).toEqual(none);
  });
});

import { randomUUID } from "node:crypto";
import { BACKOFFICE_ROLES, rightOf, type BackofficeRole } from "@fastgo/domain";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Db } from "../db/index.ts";
import type { Actor } from "../http/session.ts";
import { OrdersRepo } from "../orders/orders.repo.ts";
import { seedMerchants, startTestDb, type TestDb } from "./harness.ts";

// GH-221 (P2c): migration 0041 at the database level: BO-04 (the phone order: who may order for a customer, which accounts are a customer),
// DR04 (the roles, from the STORED role: RV-19), R102 (the phone of the customer is reported as it is stored), R105 (a closed account),
// R605 (the return balance of the customer), and the history of the order: the staff member is the actor of its events. Real Postgres, real RLS,
// the login of the app. The HTTP behaviour is in orders-phone.int.test.ts. All names and phones are fake.

let db: TestDb;
let ids: Awaited<ReturnType<typeof seedMerchants>>;
let appDb: Db;
let orders: OrdersRepo;
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);
const one = async (text: string, values: unknown[] = []) => (await q(text, values)).rows[0];

const staffIds = {} as Record<BackofficeRole, string>;
const as = (role: BackofficeRole): Actor => ({
  userId: staffIds[role],
  accountId: staffIds[role],
  role,
});
let zone1: string;
let zone2: string;
let client: string;
let verifiedClient: string;
let shop: string;
let shopCompany: string;

beforeAll(async () => {
  db = await startTestDb();
  ids = await seedMerchants(db);
  appDb = new Db(db.url("fastgo_app"), 6);
  orders = new OrdersRepo(appDb);
  for (const role of BACKOFFICE_ROLES) {
    staffIds[role] = randomUUID();
    await q("insert into core.accounts (id, kind, role, full_name) values ($1, 'staff', $2, $3)", [
      staffIds[role],
      role,
      `Test ${role}`,
    ]);
  }
  const zones = (await q("select id from core.zones order by id limit 2")).rows;
  zone1 = zones[0].id;
  zone2 = zones[1].id;
  client = (
    await one(
      "insert into core.accounts (kind, role, full_name, phone_e164) values ('customer', 'individual', 'Client Test Non Verifie', '+21620888001') returning id",
    )
  ).id;
  verifiedClient = (
    await one(
      "insert into core.accounts (kind, role, full_name, phone_e164, phone_verified_at) values ('customer', 'individual', 'Client Test Verifie', '+21620888002', now()) returning id",
    )
  ).id;
  shop = (
    await one(
      "insert into core.accounts (kind, role, full_name, phone_e164, phone_verified_at) values ('merchant', 'merchant', 'Boutique Test Phone', '+21620888003', now()) returning id",
    )
  ).id;
  shopCompany = ids.companyA;
  await q(
    "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
    [shopCompany, shop],
  );
}, 240_000);
afterAll(async () => {
  await appDb?.close();
  await db?.stop();
});

describe("BO-04 DR04 R102 GH-221: core.phone_order_customer, who may order for whom", () => {
  it("DR04 BO-04: Agent, Operations and Admin get the customer as stored; every other role is refused (ACCESS_DENIED), from the matrix of the cahier", async () => {
    for (const role of BACKOFFICE_ROLES) {
      const call = orders.phoneCustomer(as(role), verifiedClient);
      if (rightOf(role, "DR04") !== "–")
        await expect(call, role).resolves.toEqual({
          id: verifiedClient,
          role: "individual",
          phone: "+21620888002",
          phoneVerified: true,
          companyId: null,
          returnBalanceMillimes: 0,
        });
      else await expect(call, role).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    }
  });

  it("DR04: a customer, a merchant and a driver are refused too", async () => {
    const driver = (
      await one(
        "insert into core.accounts (kind, role, full_name, phone_e164) values ('staff', 'driver', 'Livreur Test Phone', '+21620888009') returning id",
      )
    ).id;
    for (const actor of [
      { userId: client, accountId: client, role: "individual" },
      { userId: shop, accountId: shopCompany, role: "merchant" },
      { userId: driver, accountId: driver, role: "driver" },
    ] as Actor[])
      await expect(orders.phoneCustomer(actor, verifiedClient), actor.role).rejects.toMatchObject({
        code: "ACCESS_DENIED",
      });
  });

  it("RV-19: the STORED role decides: a session that claims `agent` over a stored accountant is refused", async () => {
    const liar: Actor = {
      userId: staffIds.accountant,
      accountId: staffIds.accountant,
      role: "agent",
    };
    await expect(orders.phoneCustomer(liar, verifiedClient)).rejects.toMatchObject({
      code: "ACCESS_DENIED",
    });
  });

  it("RV-19: a closed staff account is refused, even with a live session", async () => {
    const gone = randomUUID();
    await q(
      "insert into core.accounts (id, kind, role, status, closed_at) values ($1, 'staff', 'agent', 'closed', now())",
      [gone],
    );
    await expect(
      orders.phoneCustomer({ userId: gone, accountId: gone, role: "agent" }, verifiedClient),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
  });

  it("R102: the phone of the customer is reported as stored: not verified stays false (the API answers 422 phoneNotVerified)", async () => {
    expect(await orders.phoneCustomer(as("agent"), client)).toMatchObject({
      id: client,
      phoneVerified: false,
    });
  });

  it("BO-04: a merchant customer comes with its company; a merchant with no company is not a customer to order for", async () => {
    expect(await orders.phoneCustomer(as("operations"), shop)).toEqual({
      id: shop,
      role: "merchant",
      phone: "+21620888003",
      phoneVerified: true,
      companyId: shopCompany,
      returnBalanceMillimes: 0,
    });
    const orphan = (
      await one(
        "insert into core.accounts (kind, role, full_name, phone_e164, phone_verified_at) values ('merchant', 'merchant', 'Boutique Test Sans Societe', '+21620888004', now()) returning id",
      )
    ).id;
    expect(await orders.phoneCustomer(as("operations"), orphan)).toBeNull();
  });

  it("R105 BO-04: unknown, closed, staff and driver accounts, and a phone-less id, all answer exactly the same: null", async () => {
    const closed = (
      await one(
        "insert into core.accounts (kind, role, full_name, phone_e164) values ('customer', 'individual', 'Client Test Ferme Phone', '+21620888005') returning id",
      )
    ).id;
    await q(
      `update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, email = null,
              google_sub = null, password_hash = null, phone_verified_at = null where id = $1`,
      [closed],
    );
    const driver = (await one("select id from core.accounts where phone_e164 = '+21620888009'")).id;
    const answers = await Promise.all(
      [randomUUID(), closed, staffIds.admin, driver].map((id) =>
        orders.phoneCustomer(as("agent"), id).then(
          (r) => ({ ok: r }),
          (e: unknown) => ({ error: String(e) }),
        ),
      ),
    );
    expect(answers).toEqual([{ ok: null }, { ok: null }, { ok: null }, { ok: null }]);
  });

  it("R605 BO-04: the unpaid return fees of the CUSTOMER are reported (settled ones are not), whoever the staff member is", async () => {
    const owed = (
      await one(
        "insert into core.accounts (kind, role, full_name, phone_e164, phone_verified_at) values ('customer', 'individual', 'Client Test Doit', '+21620888006', now()) returning id",
      )
    ).id;
    const order = randomUUID();
    const address = (
      await one(
        "insert into core.addresses (owner_account_id, line) values ($1, 'Rue Test') returning id",
        [owed],
      )
    ).id;
    const recipient = (
      await one(
        "insert into core.recipients (owner_account_id, name, phone_e164, address_id) values ($1, 'Destinataire Test', '+21620100099', $2) returning id",
        [owed, address],
      )
    ).id;
    await q(
      `insert into core.orders (id, tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes,
         pickup_address_id, recipient_id, status, sender_name, sender_phone, pickup_slot_start, pickup_slot_end, departure_zone_id, arrival_zone_id)
       values ($1, 'FG-PH01-0000', $2, $2, 'standard', 'cashPickup', 'sender', 5000,
         $5, $3, 'returned', 'Expediteur Test', '+21620100001', now(), now() + interval '2 hours', $4, $4)`,
      [order, owed, recipient, zone1, address],
    );
    const parcels = [randomUUID(), randomUUID()];
    for (const [i, id] of parcels.entries())
      await q(
        `insert into core.parcels (id, order_id, position, barcode, size, weight_declared_g, proof_level) values ($1, $2, $3, $4, 'small', 1000, 'codeOrPhotoWithPosition')`,
        [id, order, i + 1, `FG-PH01-0000-${i + 1}`],
      );
    await q(
      "insert into core.return_charges (parcel_id, order_id, account_id, amount_millimes) values ($1, $2, $3, 4000)",
      [parcels[0], order, owed],
    );
    await q(
      "insert into core.return_charges (parcel_id, order_id, account_id, amount_millimes, settled_at, settled_by) values ($1, $2, $3, 9000, now(), $4)",
      [parcels[1], order, owed, staffIds.admin],
    );
    for (const role of ["agent", "operations", "admin"] as const)
      expect(await orders.phoneCustomer(as(role), owed), role).toMatchObject({
        returnBalanceMillimes: 4000,
      });
  });
});

describe("BO-04 DR04 GH-221: the history of an order made by staff for a customer", () => {
  /** An order as the insert of a phone order leaves it: owned by the customer, created by the staff member (the superuser sets it up). */
  async function phoneOrder(creator: string, owner: { account?: string; company?: string }) {
    const id = randomUUID();
    const address = (
      await one(
        "insert into core.addresses (owner_account_id, owner_company_id, line) values ($1, $2, 'Rue Test') returning id",
        [owner.account ?? null, owner.company ?? null],
      )
    ).id;
    const recipient = (
      await one(
        "insert into core.recipients (owner_account_id, owner_company_id, name, phone_e164, address_id) values ($1, $2, 'Destinataire Test', '+21620100099', $3) returning id",
        [owner.account ?? null, owner.company ?? null, address],
      )
    ).id;
    await q(
      `insert into core.orders (id, tracking_number, owner_account_id, owner_company_id, created_by, service, payment_mode, freight_payer,
         total_millimes, pickup_address_id, recipient_id, sender_name, sender_phone, pickup_slot_start, pickup_slot_end, departure_zone_id, arrival_zone_id)
       values ($1, $2, $3, $4, $5, 'standard', 'cashPickup', 'sender', 5000, $6, $7, 'Expediteur Test', '+21620100001', now(), now() + interval '2 hours', $8, $9)`,
      [
        id,
        `FG-${randomUUID().slice(0, 4).toUpperCase()}-${randomUUID().slice(0, 4).toUpperCase()}`,
        owner.account ?? null,
        owner.company ?? null,
        creator,
        address,
        recipient,
        zone1,
        zone2,
      ],
    );
    await q(
      `insert into core.parcels (order_id, position, barcode, size, weight_declared_g, proof_level) values ($1, 1, $2, 'small', 1000, 'codeOrPhotoWithPosition')`,
      [id, `FG-${id.slice(0, 8)}-1`],
    );
    return id;
  }
  const events = async (order: string) =>
    (
      await q(
        "select subject_type, from_status, to_status, actor_id from core.status_events where order_id = $1 order by seq",
        [order],
      )
    ).rows;
  const record = (actor: Actor, order: string) =>
    appDb.withActor(actor, (tx) =>
      tx.execute(sql`select core.record_order_created(${order}::uuid)`),
    );
  const lock = (actor: Actor, order: string) =>
    appDb.withActor(actor, (tx) =>
      tx.execute(sql`select core.lock_order(${order}::uuid, 'creator') as f`),
    );

  it("BO-04: record_order_created writes the order and parcel events with the STAFF member as actor, for the order of a customer", async () => {
    for (const role of ["agent", "operations", "admin"] as const) {
      const order = await phoneOrder(staffIds[role], { account: verifiedClient });
      await record(as(role), order);
      expect(
        (await events(order)).map((e) => [e.subject_type, e.to_status, e.actor_id]),
        role,
      ).toEqual([
        ["order", "received", staffIds[role]],
        ["parcel", "to_collect", staffIds[role]],
      ]);
    }
  });

  it("BO-04: the same for the order of a merchant's company", async () => {
    const order = await phoneOrder(staffIds.agent, { company: shopCompany });
    await record(as("agent"), order);
    expect((await events(order)).map((e) => e.actor_id)).toEqual([staffIds.agent, staffIds.agent]);
  });

  it("DR04: another staff member, the customer, a logistics creator and a driver cannot write that history (one 'not found')", async () => {
    const order = await phoneOrder(staffIds.agent, { account: verifiedClient });
    const customerActor: Actor = {
      userId: verifiedClient,
      accountId: verifiedClient,
      role: "individual",
    };
    for (const actor of [as("operations"), as("logistics"), customerActor])
      await expect(record(actor, order)).rejects.toThrow();
    // a creator whose stored role does not place phone orders (logistics) gets no history either, even for an order he made
    const byLogistics = await phoneOrder(staffIds.logistics, { account: verifiedClient });
    await expect(record(as("logistics"), byLogistics)).rejects.toThrow();
    expect(await events(order)).toEqual([]);
    expect(await events(byLogistics)).toEqual([]);
  });

  it("R805 BO-04: journal_phone_order trusts nobody: the owner of the order or a member of its company is journaled, any other customer is refused and nothing is written", async () => {
    const journal = (actor: Actor, order: string, customer: string) =>
      appDb.withActor(actor, (tx) =>
        tx.execute(sql`select core.journal_phone_order(${order}::uuid, ${customer}::uuid)`),
      );
    const rows = async (order: string) =>
      (
        await q(
          "select details->>'customer_id' as c from gestion.audit_events where entity = 'order' and entity_id = $1 and action = 'order.phone_created'",
          [order],
        )
      ).rows.map((r) => r.c);
    const own = await phoneOrder(staffIds.agent, { account: verifiedClient });
    await journal(as("agent"), own, verifiedClient);
    expect(await rows(own)).toEqual([verifiedClient]);
    const company = await phoneOrder(staffIds.agent, { company: shopCompany });
    await journal(as("agent"), company, shop);
    expect(await rows(company)).toEqual([shop]);
    // another customer, a member of another company, a staff id and an unknown id: refused (42501), no row
    for (const [order, other] of [
      [own, client],
      [own, shop],
      [company, verifiedClient],
      [company, staffIds.agent],
      [own, randomUUID()],
    ] as const) {
      await expect(journal(as("agent"), order, other)).rejects.toThrow();
    }
    expect(await rows(own)).toEqual([verifiedClient]);
    expect(await rows(company)).toEqual([shop]);
  });

  it("BO-04: lock_order in mode creator (the automatic confirmation) accepts the staff creator of the order, and nobody else", async () => {
    const order = await phoneOrder(staffIds.operations, { account: verifiedClient });
    const ok = (await lock(as("operations"), order)).rows[0] as { f: { status: string } };
    expect(ok.f.status).toBe("received");
    await expect(lock(as("agent"), order)).rejects.toThrow();
    await expect(
      lock({ userId: verifiedClient, accountId: verifiedClient, role: "individual" }, order),
    ).rejects.toThrow();
  });

  it("BO-04: a staff member's own session cannot lock an order of a customer that somebody else created", async () => {
    const byCustomer = await phoneOrder(verifiedClient, { account: verifiedClient });
    await expect(lock(as("admin"), byCustomer)).rejects.toThrow();
  });
});

describe("BO-04 GH-221: the rights of the definer's owner", () => {
  it("the app login still cannot read the accounts of others by itself except through the staff policy, and cannot call the definer without a role", async () => {
    await expect(
      appDb.withNoActor((tx) =>
        tx.execute(sql`select core.phone_order_customer(${verifiedClient}::uuid)`),
      ),
    ).rejects.toThrow();
  });
});

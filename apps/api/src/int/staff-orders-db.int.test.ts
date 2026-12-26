import { randomUUID } from "node:crypto";
import { BACKOFFICE_ROLES, rightOf, type BackofficeRole } from "@fastgo/domain";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CustomersRepo } from "../customers/customers.repo.ts";
import { Db } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { OrdersRepo } from "../orders/orders.repo.ts";
import type { ListQuery } from "../orders/orders.service.ts";
import { parseSearch } from "../orders/staff-search.ts";
import { seedMerchants, startTestDb, type TestDb } from "./harness.ts";

// GH-221 (P2a): migration 0039 and the staff reads at the database level: BO-03 (the list filters, the staff block, the actor of an event),
// DR04 and DR12 (who may look a customer up), BO-04 (the lookup and its audit), R105 (a closed account). Real Postgres, real RLS, the
// logins of the app. The HTTP behaviour is in staff-orders.int.test.ts. All names and phones are fake.

let db: TestDb;
let ids: Awaited<ReturnType<typeof seedMerchants>>;
let appDb: Db;
let orders: OrdersRepo;
let customers: CustomersRepo;
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);
const one = async (text: string, values: unknown[] = []) => (await q(text, values)).rows[0];

const staffIds = {} as Record<BackofficeRole | "driver", string>;
const as = (role: BackofficeRole | "driver"): Actor => ({
  userId: staffIds[role],
  accountId: staffIds[role],
  role,
});
const merchantA: Actor = { userId: "", accountId: "", role: "merchant" };
const merchantB: Actor = { userId: "", accountId: "", role: "merchant" };
let zone1: string;
let zone2: string;
let driver1: string;
let driver2: string;
const AT = new Date("2026-12-15T10:00:00.000Z");

let seq = 0;
type NewOrder = {
  status?: string;
  service?: string;
  senderName?: string;
  senderPhone?: string;
  recipientName?: string;
  recipientPhone?: string;
  from?: string;
  to?: string;
  createdBy?: string;
  company?: string;
  address?: string;
};
/** An order as the API writes one (both slots, both zones, a sender), with the tracking number it is named by in the tests. */
async function newOrder(o: NewOrder = {}): Promise<{ id: string; tracking: string }> {
  seq += 1;
  const id = randomUUID();
  const recipient = randomUUID();
  const tracking = `FG-S${String(seq).padStart(3, "0")}-0000`;
  const company = o.company ?? ids.companyA;
  await q(
    `insert into core.recipients (id, owner_company_id, name, phone_e164) values ($1, $2, $3, $4)`,
    [
      recipient,
      company,
      o.recipientName ?? "Destinataire Test",
      o.recipientPhone ?? "+21620100099",
    ],
  );
  await q(
    `insert into core.orders (id, tracking_number, owner_company_id, created_by, service, payment_mode, freight_payer, total_millimes,
       pickup_address_id, recipient_id, status, sender_name, sender_phone, pickup_slot_start, pickup_slot_end, departure_zone_id, arrival_zone_id)
     values ($1, $2, $3, $4, $5, 'cashPickup', 'sender', 5000, $6, $7, $8, $9, $10, now(), now() + interval '2 hours', $11, $12)`,
    [
      id,
      tracking,
      company,
      o.createdBy ?? (company === ids.companyA ? ids.userA : ids.userB),
      o.service ?? "standard",
      o.address ?? (company === ids.companyA ? ids.addressA : ids.addressB),
      recipient,
      o.status ?? "confirmed",
      o.senderName ?? "Expediteur Test",
      o.senderPhone ?? "+21620100001",
      o.from ?? zone1,
      o.to ?? zone2,
    ],
  );
  return { id, tracking };
}
/** A mission as the dispatch writes it: `accepted` and `arrived` carry their acceptance time, `refused` its reason (0033 CHECKs). */
const mission = async (order: string, driver: string | null, status: string, kind = "pickup") =>
  (
    await one(
      `insert into core.missions (order_id, driver_id, kind, status, accepted_at, refusal_reason)
       values ($1, $2, $3, $4, case when $4::text in ('accepted', 'arrived') then now() end, case when $4::text = 'refused' then 'Refus de test' end) returning id`,
      [order, driver, kind, status],
    )
  ).id as string;

const list = async (
  actor: Actor,
  staff: Omit<NonNullable<ListQuery["staff"]>, "at">,
  extra = {},
) => {
  const page = await orders.list(actor, { limit: 100, staff: { at: AT, ...staff }, ...extra });
  if (page === "badCursor") throw new Error("bad cursor");
  return page.items.map((i) => i.tracking_number).sort();
};

beforeAll(async () => {
  db = await startTestDb();
  ids = await seedMerchants(db);
  appDb = new Db(db.url("fastgo_app"), 6);
  orders = new OrdersRepo(appDb);
  customers = new CustomersRepo(appDb);
  // A merchant acts for a company: `accountId` is the company (session.ts).
  Object.assign(merchantA, { userId: ids.userA, accountId: ids.companyA });
  Object.assign(merchantB, { userId: ids.userB, accountId: ids.companyB });
  for (const role of [...BACKOFFICE_ROLES, "driver"] as const) {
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
  driver1 = (
    await one(
      "insert into core.accounts (kind, role, full_name, phone_e164) values ('staff', 'driver', 'Livreur Test Un', '+21620555001') returning id",
    )
  ).id;
  driver2 = (
    await one(
      "insert into core.accounts (kind, role, full_name, phone_e164) values ('staff', 'driver', 'Livreur Test Deux', '+21620555002') returning id",
    )
  ).id;
}, 240_000);
afterAll(async () => {
  await appDb?.close();
  await db?.stop();
});

describe("BO-03 GH-221: the staff filters of the list, against the real database", () => {
  let samir: { id: string; tracking: string };
  let karim: { id: string; tracking: string };
  let done: { id: string; tracking: string };
  let withDriver: { id: string; tracking: string };
  let afterRefusal: { id: string; tracking: string };
  let deliveryOnly: { id: string; tracking: string };
  let other: { id: string; tracking: string };

  beforeAll(async () => {
    samir = await newOrder({
      service: "express",
      senderName: "Samir Exemple",
      senderPhone: "+21620111111",
      recipientName: "Leila Modele",
      recipientPhone: "+21620222222",
      from: zone1,
      to: zone1,
    });
    karim = await newOrder({
      service: "standard",
      senderName: "Karim Exemple",
      senderPhone: "+21620333333",
      recipientName: "Nour Modele",
      recipientPhone: "+21620444444",
      from: zone2,
      to: zone2,
    });
    done = await newOrder({ status: "delivered", service: "express", from: zone1, to: zone1 });
    withDriver = await newOrder({ from: zone2, to: zone2 });
    await mission(withDriver.id, driver1, "proposed");
    afterRefusal = await newOrder({ from: zone2, to: zone2 });
    await mission(afterRefusal.id, driver1, "refused");
    deliveryOnly = await newOrder({ from: zone2, to: zone2 });
    await mission(deliveryOnly.id, driver2, "accepted", "delivery");
    // An order of another company: staff read it too, a merchant of company A never does.
    other = await newOrder({
      company: ids.companyB,
      senderName: "Samir Autre",
      from: zone2,
      to: zone2,
    });
  });

  it("BO-03 q: an E.164 phone is exact, sender or recipient", async () => {
    expect(await list(as("agent"), { search: parseSearch("+21620111111") })).toEqual([
      samir.tracking,
    ]);
    expect(await list(as("agent"), { search: parseSearch("+21620444444") })).toEqual([
      karim.tracking,
    ]);
    // exact: a prefix of a phone is not a phone, and is below the name minimum of digits only if it is short
    expect(await list(as("agent"), { search: parseSearch("+2162011111") })).toEqual([]);
  });

  it("BO-03 q: a tracking number or its prefix", async () => {
    expect(await list(as("agent"), { search: parseSearch(samir.tracking.toLowerCase()) })).toEqual([
      samir.tracking,
    ]);
    const prefix = await list(as("agent"), { search: parseSearch("FG-S") });
    expect(prefix).toEqual(
      expect.arrayContaining([samir.tracking, karim.tracking, other.tracking]),
    );
  });

  it("BO-03 q: a name goes through the trigram search, case and accents of the text as typed, sender or recipient, 3 characters at least", async () => {
    expect(await list(as("agent"), { search: parseSearch("amir") })).toEqual(
      [samir.tracking, other.tracking].sort(),
    );
    expect(await list(as("agent"), { search: parseSearch("KARIM") })).toEqual([karim.tracking]);
    expect(await list(as("agent"), { search: parseSearch("leila") })).toEqual([samir.tracking]);
    expect(await list(as("agent"), { search: parseSearch("Nour Mod") })).toEqual([karim.tracking]);
    // `%` and `_` are only themselves
    expect(await list(as("agent"), { search: parseSearch("%%%") })).toEqual([]);
    expect(await list(as("agent"), { search: parseSearch("K_rim") })).toEqual([]);
  });

  it("BO-03: the trigram indexes of 0039 exist and the planner uses them for the name search", async () => {
    await q("set enable_seqscan = off");
    try {
      for (const [table, column, index] of [
        ["core.orders", "sender_name", "orders_sender_name_trgm"],
        ["core.recipients", "name", "recipients_name_trgm"],
      ] as const) {
        const plan = (await q(`explain select 1 from ${table} where ${column} ilike '%amir%'`)).rows
          .map((r) => r["QUERY PLAN"])
          .join("\n");
        expect([index, plan]).toEqual([index, expect.stringContaining(index)]);
      }
    } finally {
      await q("reset enable_seqscan");
    }
  });

  it("BO-03 service: the orders of any of the services", async () => {
    const express = await list(as("agent"), { service: ["express"] });
    expect(express).toEqual(expect.arrayContaining([samir.tracking, done.tracking]));
    expect(express).not.toContain(karim.tracking);
    const both = await list(as("agent"), { service: ["express", "standard"] });
    expect(both).toEqual(expect.arrayContaining([samir.tracking, karim.tracking]));
  });

  it("BO-03 zone: orders that leave from it or arrive in it", async () => {
    const mixed = await newOrder({ from: zone1, to: zone2 });
    const z1 = await list(as("agent"), { zone: zone1 });
    expect(z1).toEqual(expect.arrayContaining([samir.tracking, done.tracking, mixed.tracking]));
    expect(z1).not.toContain(karim.tracking);
    expect(await list(as("agent"), { zone: zone2 })).toEqual(
      expect.arrayContaining([karim.tracking, mixed.tracking]),
    );
    expect(await list(as("agent"), { zone: randomUUID() })).toEqual([]);
  });

  it("BO-03 driver_id: the orders whose ACTIVE mission belongs to the driver (proposed counts; refused does not; a delivery mission counts)", async () => {
    expect(await list(as("agent"), { driverId: driver1 })).toEqual([withDriver.tracking]);
    expect(await list(as("agent"), { driverId: driver2 })).toEqual([deliveryOnly.tracking]);
    expect(await list(as("agent"), { driverId: randomUUID() })).toEqual([]);
  });

  it("BO-03 unassigned: confirmed orders with no active pickup mission; `proposed` is active; refused and delivery-only are not", async () => {
    const got = await list(as("agent"), { unassigned: true });
    expect(got).toEqual(
      expect.arrayContaining([
        samir.tracking,
        karim.tracking,
        afterRefusal.tracking,
        deliveryOnly.tracking,
      ]),
    );
    expect(got).not.toContain(withDriver.tracking);
    expect(got).not.toContain(done.tracking); // not confirmed
    // `false` is no filter
    expect(await list(as("agent"), { unassigned: false })).toEqual(
      expect.arrayContaining([withDriver.tracking, done.tracking]),
    );
  });

  it("BO-03 late: `false` is no filter, and an order with no promised time (no pickup yet) is never late (SUI-01 GH-272 has the ETA cases)", async () => {
    expect(await list(as("agent"), { late: true })).not.toContain(samir.tracking);
    expect(await list(as("agent"), { late: false })).toEqual(
      expect.arrayContaining([samir.tracking]),
    );
  });

  it("BO-03: the filters combine (AND), and the existing status and tracking filters still apply", async () => {
    expect(
      await list(as("agent"), { service: ["express"], zone: zone1 }, { status: ["confirmed"] }),
    ).toEqual([samir.tracking]);
    expect(
      await list(as("agent"), { search: parseSearch("amir") }, { tracking: samir.tracking }),
    ).toEqual([samir.tracking]);
  });

  it("DR04 RLS: a merchant's list never opens another company's rows, whatever the filter says; staff roles that read orders do see them", async () => {
    // Even if a filter reached the repo (the service refuses it first), the RLS shows a merchant only their own orders.
    expect(await list(merchantB, { search: parseSearch("Karim") })).toEqual([]);
    expect(await list(merchantA, { search: parseSearch("amir") })).toEqual([samir.tracking]);
    expect(await list(merchantB, { search: parseSearch("amir") })).toEqual([other.tracking]);
    for (const role of ["agent", "operations", "logistics", "customer_service", "admin"] as const)
      expect(await list(as(role), { search: parseSearch("amir") })).toEqual(
        [samir.tracking, other.tracking].sort(),
      );
    // accountant and management do not read orders (R__access.sql: staff_reads_orders)
    for (const role of ["accountant", "management"] as const)
      expect(await list(as(role), { search: parseSearch("amir") })).toEqual([]);
  });
});

describe("BO-03 R105 GH-221: getOrder, the staff block and the actor of each event", () => {
  const event = (order: string, status: string, actor: string | null, minutes: number) =>
    q(
      `insert into core.status_events (order_id, subject_type, subject_id, to_status, actor_id, occurred_at)
       values ($1, 'order', $1, $2, $3, now() + ($4 || ' minutes')::interval)`,
      [order, status, actor, String(minutes)],
    );

  it("BO-03: channel `phone` when staff created the order, `web` when its owner did; the driver and the active mission of MISSION_ACTIVE", async () => {
    const byPhone = await newOrder({ createdBy: staffIds.agent });
    const byWeb = await newOrder();
    expect((await orders.get(as("agent"), byPhone.id))?.staff).toEqual({
      recurring_order: null,
      channel: "phone",
      hold_reasons: [],
      driver: null,
      active_mission: null,
    });
    expect((await orders.get(as("agent"), byWeb.id))?.staff?.channel).toBe("web");

    for (const status of ["proposed", "accepted", "arrived"] as const) {
      const o = await newOrder();
      const m = await mission(o.id, driver1, status);
      expect((await orders.get(as("operations"), o.id))?.staff).toEqual({
        recurring_order: null,
        channel: "web",
        hold_reasons: [],
        driver: { id: driver1, name: "Livreur Test Un", phone: "+21620555001" },
        active_mission: { id: m, kind: "pickup", status },
      });
    }
    for (const status of ["refused", "expired", "finished"] as const) {
      const o = await newOrder();
      await mission(o.id, driver1, status);
      expect((await orders.get(as("operations"), o.id))?.staff).toMatchObject({
        driver: null,
        active_mission: null,
      });
    }
  });

  it("BO-03: with a refused mission before and a new active one, the active one is shown", async () => {
    const o = await newOrder();
    await mission(o.id, driver1, "refused");
    const m = await mission(o.id, driver2, "proposed");
    expect((await orders.get(as("agent"), o.id))?.staff).toMatchObject({
      driver: { id: driver2 },
      active_mission: { id: m },
    });
  });

  it("BO-03: every staff role that reads orders gets the block; the roles that do not read orders get 'not found'", async () => {
    const o = await newOrder();
    for (const role of ["agent", "operations", "logistics", "customer_service", "admin"] as const)
      expect([role, (await orders.get(as(role), o.id))?.staff?.channel]).toEqual([role, "web"]);
    for (const role of ["accountant", "management"] as const)
      expect(await orders.get(as(role), o.id)).toBeNull();
  });

  it("BO-03 R105: the actor of an event: system, customer, staff, driver; a closed account keeps its kind and has no name", async () => {
    const o = await newOrder();
    const person = (
      await one(
        "insert into core.accounts (kind, role, full_name, phone_e164) values ('customer', 'individual', 'Client Test Ferme', '+21620666001') returning id",
      )
    ).id as string;
    await event(o.id, "received", null, 1);
    await event(o.id, "confirmed", staffIds.agent, 2);
    await event(o.id, "assigned", driver1, 3);
    await event(o.id, "canceled", person, 4);

    const before = (await orders.get(as("agent"), o.id))!.events.map((e) => e.actor);
    expect(before).toEqual([
      { kind: "system", name: null },
      { kind: "staff", name: "Test agent" },
      { kind: "driver", name: "Livreur Test Un" },
      { kind: "customer", name: "Client Test Ferme" },
    ]);

    // R105: the account is closed and its identity erased (accounts_closed_erased); the history keeps the fact, not the person.
    await q(
      `update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, email = null,
              google_sub = null, password_hash = null, phone_verified_at = null where id = $1`,
      [person],
    );
    const after = (await orders.get(as("agent"), o.id))!.events.map((e) => e.actor);
    expect(after[3]).toEqual({ kind: "customer", name: null });
    expect(JSON.stringify(await orders.get(as("admin"), o.id))).not.toContain("Client Test Ferme");
  });

  it("DR04 BO-03: a customer or merchant never gets the staff block or an actor: both are null, and nothing of the accounts is read", async () => {
    const o = await newOrder({ createdBy: staffIds.agent });
    await event(o.id, "received", ids.userA, 1);
    await event(o.id, "confirmed", staffIds.agent, 2);
    const detail = (await orders.get(merchantA, o.id))!;
    expect(detail.staff).toBeNull();
    expect(detail.events).toHaveLength(2);
    expect(detail.events.map((e) => e.actor)).toEqual([null, null]);
    expect(JSON.stringify(detail)).not.toMatch(/Test agent|Marchand Test|Livreur/);
    // another company's order is not found, as before
    expect(await orders.get(merchantB, o.id)).toBeNull();
  });
});

describe("BO-04 DR04 DR12 R105 GH-221: core.find_customer", () => {
  const audits = async () =>
    (
      await one(
        "select count(*)::int as n from gestion.audit_events where action = 'customerLookup'",
      )
    ).n as number;
  let client: string;
  let shop: string;

  beforeAll(async () => {
    client = (
      await one(
        "insert into core.accounts (kind, role, full_name, phone_e164, phone_verified_at) values ('customer', 'individual', 'Client Test Un', '+21620777001', now()) returning id",
      )
    ).id;
    shop = (
      await one(
        "insert into core.accounts (kind, role, full_name, phone_e164) values ('merchant', 'merchant', 'Boutique Test Trois', '+21620777002') returning id",
      )
    ).id;
    // A staff account and a driver that carry a phone (staff may have one): they must answer like an unknown number.
    await q(
      "insert into core.accounts (kind, role, full_name, phone_e164) values ('staff', 'agent', 'Agent Test Tel', '+21620777003')",
    );
    await q(
      "insert into core.accounts (kind, role, full_name, phone_e164) values ('staff', 'driver', 'Livreur Test Tel', '+21620777004')",
    );
    const closed = (
      await one(
        "insert into core.accounts (kind, role, full_name, phone_e164) values ('customer', 'individual', 'Client Test Ferme Deux', '+21620777005') returning id",
      )
    ).id;
    await q(
      `update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, email = null,
              google_sub = null, password_hash = null, phone_verified_at = null where id = $1`,
      [closed],
    );
  });

  it("DR04 DR12: Agent, Operations and Admin find the account; the answer is the contract's CustomerLookup and nothing more", async () => {
    for (const role of ["agent", "operations", "admin"] as const) {
      expect(await customers.find(as(role), "+21620777001")).toEqual({
        id: client,
        kind: "customer",
        name: "Client Test Un",
        phone_verified: true,
      });
    }
    expect(await customers.find(as("agent"), "+21620777002")).toEqual({
      id: shop,
      kind: "merchant",
      name: "Boutique Test Trois",
      phone_verified: false,
    });
  });

  it("DR04: every other back-office role, the driver, a customer and a merchant are refused (ACCESS_DENIED), and nothing is audited", async () => {
    const before = await audits();
    for (const role of BACKOFFICE_ROLES) {
      const allowed = rightOf(role, "DR04") !== "–";
      const call = customers.find(as(role), "+21620777001");
      if (allowed) await expect(call).resolves.toMatchObject({ id: client });
      else await expect(call).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    }
    const allowedCount = BACKOFFICE_ROLES.filter((r) => rightOf(r, "DR04") !== "–").length;
    for (const actor of [as("driver"), merchantA, { ...merchantA, role: "individual" } as Actor])
      await expect(customers.find(actor, "+21620777001")).rejects.toMatchObject({
        code: "ACCESS_DENIED",
      });
    expect(await audits()).toBe(before + allowedCount);
  });

  it("RV-19: the STORED role decides: a session that claims `agent` over a stored accountant is refused", async () => {
    const liar: Actor = {
      userId: staffIds.accountant,
      accountId: staffIds.accountant,
      role: "agent",
    };
    await expect(customers.find(liar, "+21620777001")).rejects.toMatchObject({
      code: "ACCESS_DENIED",
    });
  });

  it("R105 DR12: a closed account, a staff account, a driver and an unknown phone all answer exactly the same: null", async () => {
    const answers = await Promise.all(
      ["+21620777005", "+21620777003", "+21620777004", "+21629999999"].map((p) =>
        customers.find(as("agent"), p).then(
          (r) => ({ ok: r }),
          (e: unknown) => ({ error: e instanceof ApiError ? e.code : String(e) }),
        ),
      ),
    );
    expect(answers).toEqual([{ ok: null }, { ok: null }, { ok: null }, { ok: null }]);
  });

  it("BO-04: every lookup is audited, found or not, as the staff user, without the phone", async () => {
    const before = await audits();
    await customers.find(as("operations"), "+21620777001");
    await customers.find(as("operations"), "+21629999998");
    expect(await audits()).toBe(before + 2);
    const rows = (
      await q(
        `select actor_id, actor_role, entity, entity_id, details from gestion.audit_events where action = 'customerLookup' order by at desc, id desc limit 2`,
      )
    ).rows;
    expect(rows.map((r) => [r.actor_id, r.actor_role, r.entity, r.details])).toEqual([
      [staffIds.operations, "operations", "customer", { found: false, phone_tail: "9998" }],
      [staffIds.operations, "operations", "customer", { found: true, phone_tail: "7001" }],
    ]);
    expect(rows[1]!.entity_id).toBe(client);
    expect(rows[0]!.entity_id).toBeNull();
    // RV-18: no complete phone anywhere in the audit
    expect(
      (
        await one(
          "select count(*)::int as n from gestion.audit_events where details::text like '%+216%' or entity_id like '+216%'",
        )
      ).n,
    ).toBe(0);
  });

  it("DR12 BO-04: the lookup log is read by Admin and Management, not by an Agent (staff_reads_audit)", async () => {
    const count = (actor: Actor) =>
      appDb.withActor(actor, async (tx) =>
        Number(
          (
            (
              await tx.execute(
                sql`select count(*) as n from gestion.audit_events where action = 'customerLookup'`,
              )
            ).rows[0] as { n: string }
          ).n,
        ),
      );
    expect(await count(as("agent"))).toBe(0);
    expect(await count(as("operations"))).toBe(0);
    expect(await count(as("admin"))).toBeGreaterThan(0);
  });

  it("the definer is owned by order_writer and executable by the app only, and a merchant cannot read another account through the table", async () => {
    const r = await one(
      `select has_function_privilege('fastgo_app', p.oid, 'execute') as app, has_function_privilege('fastgo_worker', p.oid, 'execute') as worker,
              has_function_privilege('fastgo_readonly', p.oid, 'execute') as ro, has_function_privilege('public', p.oid, 'execute') as pub,
              pg_get_userbyid(p.proowner) as owner, p.prosecdef as definer, p.proconfig::text as cfg
         from pg_proc p where p.pronamespace = 'core'::regnamespace and p.proname = 'find_customer'`,
    );
    expect(r).toEqual({
      app: true,
      worker: false,
      ro: false,
      pub: false,
      owner: "fastgo_order_writer",
      definer: true,
      cfg: expect.stringContaining("search_path=pg_catalog, core, pg_temp"),
    });
    // A merchant cannot read another account through the table: the RLS shows an account to its owner only.
    const seen = await appDb.withActor(
      merchantA,
      async (tx) =>
        (await tx.execute(sql`select id from core.accounts where phone_e164 = '+21620777001'`))
          .rows,
    );
    expect(seen).toEqual([]);
  });
});

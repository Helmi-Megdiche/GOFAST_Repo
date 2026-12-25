/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import pg from "pg";
import type { TestDb } from "./harness.ts";

// GH-234 (C3): what the cash database tests share. Everything here seeds as the superuser (fake names, fake phones); the code under test is
// always called through the app login (`asApp`) or the worker login.

export type Caller = { user: string; role: string; company?: string };

export const ROLES = [
  "agent",
  "operations",
  "logistics",
  "customer_service",
  "accountant",
  "management",
  "cashier",
  "admin",
] as const;

let seq = 0;
/** An active account of a role (staff, driver, individual or merchant). */
export async function account(db: TestDb, role: string, status = "active"): Promise<string> {
  seq += 1;
  const id = randomUUID();
  const kind = role === "individual" ? "customer" : role === "merchant" ? "merchant" : "staff";
  await db.superClient.query(
    `insert into core.accounts (id, kind, role, full_name, phone_e164) values ($1, $2, $3, $4, $5)`,
    [id, kind, role, `Test ${role} ${seq}`, `+2162055${String(1000 + seq)}`],
  );
  if (status !== "active")
    await db.superClient.query(
      `update core.accounts set status = $2, closed_at = case when $2 = 'closed' then now() end,
              full_name = case when $2 = 'closed' then null else full_name end,
              phone_e164 = case when $2 = 'closed' then null else phone_e164 end where id = $1`,
      [id, status],
    );
  return id;
}

/** A private customer with an address and a recipient (an order of it is B2C). */
export async function individual(db: TestDb) {
  const owner = await account(db, "individual");
  const address = (
    await db.superClient.query(
      `insert into core.addresses (owner_account_id, line) values ($1, 'Rue Test') returning id`,
      [owner],
    )
  ).rows[0].id as string;
  const recipient = (
    await db.superClient.query(
      `insert into core.recipients (owner_account_id, name, phone_e164, address_id) values ($1, 'Destinataire Test', '+21620000088', $2) returning id`,
      [owner, address],
    )
  ).rows[0].id as string;
  return { owner, address, recipient };
}

export type SeededMerchants = { userA: string; companyA: string; addressA: string };

export type OrderSeed = {
  /** `b2b` (a merchant order) or `b2c` (a private customer's). */
  segment?: "b2b" | "b2c";
  paymentMode?: "cashPickup" | "cashDelivery" | "account";
  total?: number;
  /** One parcel per entry: its COD (B2B only) and its state. */
  parcels?: { cod?: number; status?: string }[];
};

/** An order with its parcels. COD goes in while the order is `received` (0023), then the parcel states are set. */
export async function seedOrder(
  db: TestDb,
  merchants: SeededMerchants,
  owner: Awaited<ReturnType<typeof individual>>,
  o: OrderSeed = {},
): Promise<{ id: string; parcels: string[]; tracking: string }> {
  seq += 1;
  const q = (text: string, v: unknown[]) => db.superClient.query(text, v);
  const b2b = (o.segment ?? "b2b") === "b2b";
  const id = randomUUID();
  const tracking = `FG-K${String(seq).padStart(3, "0")}-0000`;
  const recipient = b2b
    ? (
        await q(
          `insert into core.recipients (owner_company_id, name, phone_e164) values ($1, 'D', '+21620000099') returning id`,
          [merchants.companyA],
        )
      ).rows[0].id
    : owner.recipient;
  await q(
    `insert into core.orders (id, tracking_number, owner_account_id, owner_company_id, created_by, service, payment_mode, freight_payer,
                              total_millimes, pickup_address_id, recipient_id)
     values ($1, $2, $3, $4, $5, 'standard', $6, 'sender', $7, $8, $9)`,
    [
      id,
      tracking,
      b2b ? null : owner.owner,
      b2b ? merchants.companyA : null,
      b2b ? merchants.userA : owner.owner,
      o.paymentMode ?? "cashPickup",
      o.total ?? 5000,
      b2b ? merchants.addressA : owner.address,
      recipient,
    ],
  );
  const parcels: string[] = [];
  let position = 0;
  for (const p of o.parcels ?? [{}]) {
    position += 1;
    const cod = p.cod ?? 0;
    const pid = (
      await q(
        `insert into core.parcels (order_id, size, weight_declared_g, proof_level, position, cod_millimes)
         values ($1, 'small', 800, $2, $3, $4) returning id`,
        [
          id,
          cod > 0 ? "codeOrAgentPhoneWithSignatureAndPhoto" : "codeOrPhotoWithPosition",
          position,
          cod,
        ],
      )
    ).rows[0].id as string;
    if (p.status) await q(`update core.parcels set status = $2 where id = $1`, [pid, p.status]);
    parcels.push(pid);
  }
  return { id, parcels, tracking };
}

export async function seedMission(
  db: TestDb,
  order: string,
  driver: string | null,
  o: {
    kind?: "pickup" | "delivery";
    status?: string;
    endReason?: string | null;
    finishedAt?: string;
  } = {},
): Promise<string> {
  const status = o.status ?? "finished";
  return (
    await db.superClient.query(
      // 0033 (GH-205): an accepted or arrived mission carries its acceptance time (missions_accepted_at).
      `insert into core.missions (order_id, driver_id, kind, status, end_reason, finished_at, accepted_at)
       values ($1, $2, $3, $4, $5, $6, $7) returning id`,
      [
        order,
        driver,
        o.kind ?? "pickup",
        status,
        o.endReason ?? null,
        status === "finished" ? (o.finishedAt ?? "2026-12-01T09:00:00Z") : null,
        ["accepted", "arrived", "finished"].includes(status) ? "2026-12-01T08:00:00Z" : null,
      ],
    )
  ).rows[0].id as string;
}

/** A freight entry written as the superuser in a fresh driver's open session: what a collection leaves (0 collected carries a reason). */
export async function seedFreightCash(
  db: TestDb,
  order: string,
  collected: number,
  o: { expected?: number; at?: string } = {},
): Promise<{ driver: string; mission: string }> {
  const expected = o.expected ?? (collected || 5000);
  const at = o.at ?? "2026-12-01T09:00:00Z";
  const driver = await account(db, "driver");
  const mission = await seedMission(db, order, driver);
  await db.superClient.query(
    `with s as (insert into gestion.cash_sessions (driver_id, status, opened_at) values ($1, 'open', $5) returning id)
     insert into gestion.cash_entries (session_id, driver_id, mission_id, order_id, segment, kind, expected_millimes, collected_millimes,
                                       reason, collected_at)
     select s.id, $1, $2, o.id, case when o.owner_company_id is null then 'b2c' else 'b2b' end, 'freight', $4::bigint, $6::bigint,
            case when $4::bigint <> $6::bigint then 'paidLess' end, $5
       from s, core.orders o where o.id = $3`,
    [driver, mission, order, expected, at, collected],
  );
  return { driver, mission };
}

/** One statement as the app login with the identity of one request (as Db.withActor), committed; the pg error is thrown as is. */
export async function asApp(
  db: TestDb,
  who: Caller | null,
  text: string,
  values: unknown[] = [],
  login: "fastgo_app" | "fastgo_worker" = "fastgo_app",
): Promise<Record<string, any>[]> {
  const c = new pg.Client({ connectionString: db.url(login) });
  await c.connect();
  try {
    await c.query("begin");
    await c.query(
      "select set_config('app.user_id', $1, true), set_config('app.company_id', $2, true), set_config('app.role', $3, true)",
      [
        who?.user ?? "",
        who?.company ?? "",
        who?.role ?? (login === "fastgo_worker" ? "worker" : ""),
      ],
    );
    const r = await c.query(text, values);
    await c.query("commit");
    return r.rows;
  } catch (e) {
    await c.query("rollback").catch(() => undefined);
    throw e;
  } finally {
    await c.end();
  }
}

/** The pg error code a call ends with, or "ok". */
export const codeOf = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "ok",
    (e: { code?: string }) => e.code ?? "no-code",
  );

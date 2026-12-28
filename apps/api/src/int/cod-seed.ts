/* eslint-disable @typescript-eslint/no-explicit-any */
import { account, seedMission } from "./cash-seed.ts";
import type { TestDb } from "./harness.ts";

// MER4: what the COD payout tests and the rights matrix share. Seeded as the superuser (fake names, fake phones).

export type CodMerchant = {
  company: string;
  member: string;
  address: string;
  recipient: string;
};

let seq = 0;
const one = async (db: TestDb, text: string, values: unknown[]) =>
  (await db.superClient.query(text, values)).rows[0] as Record<string, any>;

/** A company with one member, an address, a recipient and an approved weekly contract. */
export async function codMerchant(
  db: TestDb,
  o: { name?: string; offsets?: boolean } = {},
): Promise<CodMerchant> {
  seq += 1;
  const member = await account(db, "merchant");
  const company = (
    await one(db, "insert into core.companies (legal_name) values ($1) returning id", [
      o.name ?? `Boutique COD ${seq}`,
    ])
  ).id as string;
  await db.superClient.query(
    "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
    [company, member],
  );
  const address = (
    await one(
      db,
      "insert into core.addresses (owner_company_id, line) values ($1, 'Rue Test') returning id",
      [company],
    )
  ).id as string;
  const recipient = (
    await one(
      db,
      "insert into core.recipients (owner_company_id, name, phone_e164) values ($1, 'Destinataire', '+21620000078') returning id",
      [company],
    )
  ).id as string;
  const contract = (
    await one(
      db,
      `insert into core.contracts (company_id, credit_limit_millimes, payment_terms_days, cod_cycle, created_by, cod_offsets_overdue)
       values ($1, 0, 30, 'weekly', $2, $3) returning id`,
      [company, member, o.offsets ?? false],
    )
  ).id as string;
  await db.superClient.query(
    "update core.contracts set status = 'approved', approved_by = $2, approved_at = now() where id = $1",
    [contract, member],
  );
  return { company, member, address, recipient };
}

export type CodParcel = {
  order: string;
  parcel: string;
  tracking: string;
  barcode: string;
  cod: number;
  collected: number;
  deliveredAt: string;
  session: string;
  entry: string;
};

/**
 * One delivered COD parcel of the merchant: an order on account (freight 7000), a finished delivery mission, the driver's COD entry in a
 * cash session of its own. `countedAt` null leaves the session open (the cash is still with the driver).
 */
export async function codParcel(
  db: TestDb,
  m: CodMerchant,
  o: {
    cod: number;
    collected?: number;
    reason?: string;
    deliveredAt?: string;
    countedAt?: string | null;
    status?: string;
  },
): Promise<CodParcel> {
  seq += 1;
  const n = String(seq).padStart(4, "0");
  const tracking = `FG-V${n.slice(0, 3)}-${n.slice(3)}000`;
  const barcode = `PCOD${n}`;
  const collected = o.collected ?? o.cod;
  const deliveredAt = o.deliveredAt ?? "2026-12-17T10:00:00.000Z";
  const driver = await account(db, "driver");
  const order = (
    await one(
      db,
      `insert into core.orders (tracking_number, owner_company_id, created_by, service, payment_mode, freight_payer,
                                total_millimes, pickup_address_id, recipient_id)
       values ($1, $2, $3, 'standard', 'account', 'sender', 7000, $4, $5) returning id`,
      [tracking, m.company, m.member, m.address, m.recipient],
    )
  ).id as string;
  const parcel = (
    await one(
      db,
      `insert into core.parcels (order_id, size, weight_declared_g, proof_level, position, cod_millimes, barcode)
       values ($1, 'small', 800, 'codeOrAgentPhoneWithSignatureAndPhoto', 1, $2, $3) returning id`,
      [order, o.cod, barcode],
    )
  ).id as string;
  const mission = await seedMission(db, order, driver, { kind: "delivery" });
  const session = (
    await one(
      db,
      "insert into gestion.cash_sessions (driver_id, status, opened_at) values ($1, 'open', $2) returning id",
      [driver, deliveredAt],
    )
  ).id as string;
  const entry = (
    await one(
      db,
      `insert into gestion.cash_entries (session_id, driver_id, mission_id, order_id, parcel_id, segment, kind, expected_millimes,
                                         collected_millimes, reason, collected_at)
       values ($1, $2, $3, $4, $5, 'b2b', 'cod', $6, $7, $8, $9) returning id`,
      [session, driver, mission, order, parcel, o.cod, collected, o.reason ?? null, deliveredAt],
    )
  ).id as string;
  await db.superClient.query("update core.parcels set status = $2 where id = $1", [
    parcel,
    o.status ?? "handed_over",
  ]);
  await db.superClient.query("update core.orders set status = 'delivered' where id = $1", [order]);
  const countedAt = o.countedAt === undefined ? "2026-12-18T16:00:00.000Z" : o.countedAt;
  if (countedAt !== null) await countSession(db, session, collected, countedAt);
  return {
    order,
    parcel,
    tracking,
    barcode,
    cod: o.cod,
    collected,
    deliveredAt,
    session,
    entry,
  };
}

/** `expected` is what the entries add up to: another number than `total` leaves a gap on the session, not decided yet. */
export async function countSession(
  db: TestDb,
  session: string,
  total: number,
  at: string,
  expected = total,
) {
  const cashier = await account(db, "cashier");
  await db.superClient.query(
    `update gestion.cash_sessions set status = 'counted', declared_millimes = $2, declared_at = $3, counted_millimes = $2,
            expected_at_count_millimes = $5, counted_at = $3, counted_by = $4, count_reason = $6 where id = $1`,
    [session, total, at, cashier, expected, expected === total ? null : "wrongEntry"],
  );
}

/** A monthly invoice of the company (inserted by the owner), due `dueOn`, unpaid. */
export async function monthlyInvoice(
  db: TestDb,
  m: CodMerchant,
  o: { total: number; dueOn: string },
): Promise<{ id: string; number: string }> {
  seq += 1;
  const number = `FAC-2025-${String(seq).padStart(7, "0")}`;
  const id = (
    await one(
      db,
      `insert into gestion.invoices (number, customer_id, company_id, issued_at, net_millimes, total_millimes, due_millimes, buyer_name,
                                     period, due_on)
       values ($1, $2, $3, '2025-12-01T08:00:00Z', $4, $4, $4, 'Boutique', '2025-11', $5) returning id`,
      [number, m.member, m.company, o.total, o.dueOn],
    )
  ).id as string;
  return { id, number };
}

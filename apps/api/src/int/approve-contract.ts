import type { TestDb } from "./harness.ts";

/**
 * SEC3 (R104): an approved contract for a company of a test that is about something else: COD, a live key and as many orders as it wants.
 * The limit is 0, so payment on account stays refused. A company that has one keeps it.
 */
export async function approveContract(db: TestDb, company: string): Promise<void> {
  const held = await db.superClient.query(
    "select 1 from core.contracts where company_id = $1 and status = 'approved'",
    [company],
  );
  if (held.rows.length > 0) return;
  // No phone: a test file has its own numbers.
  const ops = (
    await db.superClient.query(
      "insert into core.accounts (kind, role, full_name) values ('staff', 'operations', 'Test operations') returning id",
    )
  ).rows[0].id as string;
  const { rows } = await db.superClient.query(
    `insert into core.contracts (company_id, credit_limit_millimes, payment_terms_days, cod_cycle, created_by)
       values ($1, 0, 30, 'weekly', $2) returning id`,
    [company, ops],
  );
  await db.superClient.query(
    "update core.contracts set status = 'approved', approved_by = $2, approved_at = now() - interval '1 minute' where id = $1",
    [rows[0].id, ops],
  );
}

import { cpSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../db/migrate.ts";
import { startTestDb, type TestDb } from "./harness.ts";

// ZA4 (A33, R205, R208, R801, R802, R804): 0194 on a database with orders and claims from before the price and claim values were settings:
// they keep today's values. All data is fake.
let db: TestDb;
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);

beforeAll(async () => {
  const before = mkdtempSync(join(tmpdir(), "fastgo-mig-"));
  for (const f of readdirSync(MIGRATIONS_DIR))
    if (f.startsWith("R__") || Number(f.slice(0, 4)) < 193)
      cpSync(join(MIGRATIONS_DIR, f), join(before, f));
  db = await startTestDb({ migrationsDir: before });
  const account = (
    await q(
      "insert into core.accounts (kind, role, full_name, phone_e164) values ('customer', 'individual', 'Test Valeurs', '+21622770194') returning id",
    )
  ).rows[0].id as string;
  const address = (
    await q(
      "insert into core.addresses (owner_account_id, line) values ($1, 'Rue Test') returning id",
      [account],
    )
  ).rows[0].id as string;
  const recipient = (
    await q(
      "insert into core.recipients (owner_account_id, name, phone_e164) values ($1, 'Destinataire Test', '+21620777194') returning id",
      [account],
    )
  ).rows[0].id as string;
  const order = (
    await q(
      `insert into core.orders (tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes,
         pickup_address_id, recipient_id)
       values ('FG-M001-0194', $1, $1, 'standard', 'cashPickup', 'sender', 10000, $2, $3) returning id`,
      [account, address, recipient],
    )
  ).rows[0].id as string;
  await q("insert into core.tickets (order_id, opened_by, category) values ($1, $2, 'delay')", [
    order,
    account,
  ]);
  await q("update core.pricing_settings set quote_validity_ms = 1200000");
  await migrate(db.url("fastgo_migrator"));
}, 120_000);
afterAll(async () => {
  await db?.stop();
});

describe("R205 R208 R801 R802 R804 0194 on a database with orders and claims already there", () => {
  it("R208 R801 R802 R804: an existing order and claim keep today's values, whatever the settings become", async () => {
    await q(
      `update core.pricing_settings set weight_tolerance_flat_g = 100, weight_tolerance_percent = 1, claim_report_delay_hours = 24,
         claim_flat_cap_millimes = 1, claim_reopen_days = 1, claim_answer_hours = 1`,
    );
    const order = await q(
      `select weight_tolerance_flat_g as flat, weight_tolerance_flat_up_to_g as upto, weight_tolerance_percent as percent,
              claim_report_delay_hours as delay, claim_flat_cap_millimes::int as cap from core.orders`,
    );
    expect(order.rows).toEqual([{ flat: 500, upto: 5000, percent: 10, delay: 48, cap: 100000 }]);
    const claim = await q(
      "select claim_reopen_days as days, claim_answer_hours as hours from core.tickets",
    );
    expect(claim.rows).toEqual([{ days: 30, hours: 48 }]);
  });

  it("R205: the validity in force is kept, in minutes", async () => {
    const r = await q("select quote_validity_minutes as m from core.pricing_settings");
    expect(r.rows).toEqual([{ m: 20 }]);
  });
});

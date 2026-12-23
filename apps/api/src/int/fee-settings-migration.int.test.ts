import { cpSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../db/migrate.ts";
import { startTestDb, type TestDb } from "./harness.ts";

// RA3 (R504, R505): 0107 on a database that has orders from before the return fee was snapshotted (0069): their three fees are frozen at what
// was announced then, and never follow a later change of the settings. All data is fake.
let db: TestDb;
let touched: Date;
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);

beforeAll(async () => {
  const before = mkdtempSync(join(tmpdir(), "fastgo-mig-"));
  for (const f of readdirSync(MIGRATIONS_DIR))
    if (f.startsWith("R__") || Number(f.slice(0, 4)) < 107)
      cpSync(join(MIGRATIONS_DIR, f), join(before, f));
  db = await startTestDb({ migrationsDir: before });
  const account = (
    await q(
      "insert into core.accounts (kind, role, full_name, phone_e164) values ('customer', 'individual', 'Test Frais', '+21622770107') returning id",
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
      "insert into core.recipients (owner_account_id, name, phone_e164) values ($1, 'Destinataire Test', '+21620777107') returning id",
      [account],
    )
  ).rows[0].id as string;
  await q(
    `insert into core.orders (tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes,
       pickup_address_id, recipient_id, created_at, updated_at)
     values ('FG-M001-0107', $1, $1, 'standard', 'cashPickup', 'sender', 10000, $2, $3, '2026-12-01T10:00:00Z', '2026-12-01T10:00:00Z')`,
    [account, address, recipient],
  );
  await q("update core.orders set return_fee_millimes = null, travel_fee_millimes = null");
  await q(
    "update core.pricing_settings set return_fee_millimes = 9000, travel_fee_millimes = 9000",
  );
  touched = (await q("select updated_at from core.orders")).rows[0].updated_at as Date;
  await migrate(db.url("fastgo_migrator"));
}, 120_000);
afterAll(async () => {
  await db?.stop();
});

describe("R504 R505 0107 on a database with orders from before the snapshot", () => {
  it("R504 R505: a NULL return or travel fee becomes 5000, the retry fee 0, nothing else is touched, and none follows a later change", async () => {
    await q(
      "update core.pricing_settings set retry_fee_millimes = 4000, return_fee_millimes = 8000, travel_fee_millimes = 8000",
    );
    const r = await q(
      `select return_fee_millimes as ret, travel_fee_millimes as travel, retry_fee_millimes as retry, updated_at
         from core.orders`,
    );
    expect(r.rows).toEqual([{ ret: "5000", travel: "5000", retry: "0", updated_at: touched }]);
  });
});

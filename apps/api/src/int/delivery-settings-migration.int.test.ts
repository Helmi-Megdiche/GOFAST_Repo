import { cpSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../db/migrate.ts";
import { startTestDb, type TestDb } from "./harness.ts";

// ZA3 (R501, R503, D2): 0192 on a database with orders from before the delivery values were settings: they keep what they were told
// (2 attempts, 24 h, 48 h, no threshold). All data is fake.
let db: TestDb;
let touched: Date;
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);

beforeAll(async () => {
  const before = mkdtempSync(join(tmpdir(), "fastgo-mig-"));
  for (const f of readdirSync(MIGRATIONS_DIR))
    if (f.startsWith("R__") || Number(f.slice(0, 4)) < 191)
      cpSync(join(MIGRATIONS_DIR, f), join(before, f));
  db = await startTestDb({ migrationsDir: before });
  const account = (
    await q(
      "insert into core.accounts (kind, role, full_name, phone_e164) values ('customer', 'individual', 'Test Valeurs', '+21622770192') returning id",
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
      "insert into core.recipients (owner_account_id, name, phone_e164) values ($1, 'Destinataire Test', '+21620777191') returning id",
      [account],
    )
  ).rows[0].id as string;
  await q(
    `insert into core.orders (tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes,
       pickup_address_id, recipient_id, created_at, updated_at)
     values ('FG-M001-0192', $1, $1, 'standard', 'cashPickup', 'sender', 10000, $2, $3, '2026-12-01T10:00:00Z', '2026-12-01T10:00:00Z')`,
    [account, address, recipient],
  );
  touched = (await q("select updated_at from core.orders")).rows[0].updated_at as Date;
  await migrate(db.url("fastgo_migrator"));
}, 120_000);
afterAll(async () => {
  await db?.stop();
});

describe("R501 R503 D2 0192 on a database with orders already under way", () => {
  it("R501 R503 D2 R401: an existing order has 2, 24, 48 and no threshold, untouched otherwise, whatever the settings become", async () => {
    await q(
      `update core.pricing_settings set delivery_attempts_max = 5, recipient_answer_hours = 10, depot_keeping_hours = 30,
         code_value_threshold_millimes = 1000`,
    );
    const r = await q(
      `select delivery_attempts_max as attempts, recipient_answer_hours as answer, depot_keeping_hours as keep,
              code_value_threshold_millimes as threshold, updated_at from core.orders`,
    );
    expect(r.rows).toEqual([
      { attempts: 2, answer: 24, keep: 48, threshold: null, updated_at: touched },
    ]);
  });
});

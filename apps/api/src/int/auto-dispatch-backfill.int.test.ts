import { cpSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../db/migrate.ts";
import { startTestDb, type TestDb } from "./harness.ts";

// BO-15 (0132): `core.missions.taken_back` on missions made before it. Who ended them was not kept, so every `withdrawn` or `driverRemoved`
// one counts as taken back by staff: the server then leaves the order to the dispatcher.

let db: TestDb;
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);

beforeAll(async () => {
  const before = mkdtempSync(join(tmpdir(), "fastgo-mig-0132-"));
  for (const f of readdirSync(MIGRATIONS_DIR))
    if (f.startsWith("R__") || (/^\d{4}_/.test(f) && f.slice(0, 4) < "0132"))
      cpSync(join(MIGRATIONS_DIR, f), join(before, f));
  db = await startTestDb({ migrationsDir: before });
  const owner = (
    await q(
      `insert into core.accounts (kind, role, full_name) values ('customer', 'individual', 'Client Test') returning id`,
    )
  ).rows[0].id;
  const address = (
    await q(
      `insert into core.addresses (owner_account_id, line) values ($1, 'Rue du Test') returning id`,
      [owner],
    )
  ).rows[0].id;
  const recipient = (
    await q(
      `insert into core.recipients (owner_account_id, name, phone_e164, address_id) values ($1, 'Destinataire Test', '+21620771000', $2) returning id`,
      [owner, address],
    )
  ).rows[0].id;
  const order = (
    await q(
      `insert into core.orders (tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes,
                                pickup_address_id, recipient_id, pickup_slot_start, pickup_slot_end)
       values ('FG-BKF0-0000', $1, $1, 'standard', 'cashPickup', 'sender', 5000, $2, $3, '2026-11-20T08:00:00Z', '2026-11-20T10:00:00Z') returning id`,
      [owner, address, recipient],
    )
  ).rows[0].id;
  for (const reason of ["withdrawn", "driverRemoved", "pickupFailed", "orderCanceled", null])
    await q(
      `insert into core.missions (order_id, kind, status, offered_at, end_reason, finished_at)
       values ($1, 'pickup', 'finished', now(), $2, now())`,
      [order, reason],
    );
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

describe("BO-15 0132: missions made before it", () => {
  it("BO-15: the withdrawn and removed ones count as taken back, no other", async () => {
    await migrate(db.url("fastgo_migrator"), MIGRATIONS_DIR);
    const rows = (await q("select end_reason, taken_back from core.missions")).rows;
    expect(Object.fromEntries(rows.map((r) => [String(r.end_reason), r.taken_back]))).toEqual({
      withdrawn: true,
      driverRemoved: true,
      pickupFailed: false,
      orderCanceled: false,
      null: false,
    });
  });
});

import { cpSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../db/migrate.ts";
import { startTestDb, type TestDb } from "./harness.ts";

// BO-15 (0189): `core.round_stops.joined_after` on stops made before it: the latest mission of the order and leg at the migration, so the
// order stays held by its round until a later app offer is refused or expires.

let db: TestDb;
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);
let latest: string;

beforeAll(async () => {
  const before = mkdtempSync(join(tmpdir(), "fastgo-mig-0189-"));
  for (const f of readdirSync(MIGRATIONS_DIR))
    if (f.startsWith("R__") || (/^\d{4}_/.test(f) && f.slice(0, 4) < "0189"))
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
      `insert into core.recipients (owner_account_id, name, phone_e164, address_id) values ($1, 'Destinataire Test', '+21620771001', $2) returning id`,
      [owner, address],
    )
  ).rows[0].id;
  const order = (
    await q(
      `insert into core.orders (tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes,
                                pickup_address_id, recipient_id, pickup_slot_start, pickup_slot_end)
       values ('FG-BKF1-0000', $1, $1, 'standard', 'cashPickup', 'sender', 5000, $2, $3, '2026-11-20T08:00:00Z', '2026-11-20T10:00:00Z') returning id`,
      [owner, address, recipient],
    )
  ).rows[0].id;
  for (const at of ["2026-11-20T06:00:00Z", "2026-11-20T07:00:00Z"])
    latest = (
      await q(
        `insert into core.missions (order_id, kind, status, offered_at, expires_at) values ($1, 'pickup', 'expired', $2, $2) returning id`,
        [order, at],
      )
    ).rows[0].id;
  const round = (
    await q(
      `insert into core.rounds (name, start_at, created_by, created_at) values ('Lac', now(), $1, now()) returning id`,
      [owner],
    )
  ).rows[0].id;
  for (const [i, leg] of (["pickup", "delivery"] as const).entries())
    await q(
      `insert into core.round_stops (round_id, order_id, leg, position) values ($1, $2, $3, $4)`,
      [round, order, leg, i],
    );
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

describe("BO-15 0189: the stops made before it", () => {
  it("BO-15 R303: joined after the latest mission of their leg, none without one", async () => {
    await migrate(db.url("fastgo_migrator"), MIGRATIONS_DIR);
    const rows = (await q("select leg, joined_after from core.round_stops order by position")).rows;
    expect(rows).toEqual([
      { leg: "pickup", joined_after: latest },
      { leg: "delivery", joined_after: null },
    ]);
  });
});

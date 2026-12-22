import { cpSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../db/migrate.ts";
import { startTestDb, type TestDb } from "./harness.ts";

// ADM2 (R206): 0083 on a database whose prices have two `valid_from` dates: each date becomes one approved general grid holding the prices
// that were in force then.
let db: TestDb;
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);
const SECOND = "2026-12-31T23:30:00Z"; // already 1 January in Tunis

beforeAll(async () => {
  const before = mkdtempSync(join(tmpdir(), "fastgo-mig-"));
  for (const f of readdirSync(MIGRATIONS_DIR))
    if (f.startsWith("R__") || Number(f.slice(0, 4)) < 83)
      cpSync(join(MIGRATIONS_DIR, f), join(before, f));
  db = await startTestDb({ migrationsDir: before });
  await q(
    "insert into core.prices (service_code, with_packaging, millimes, valid_from) values ('standard', false, 11000, $1)",
    [SECOND],
  );
  // Orders made before 0083, one before the second date and one after it.
  const account = (
    await q(
      "insert into core.accounts (kind, role, full_name, phone_e164) values ('customer', 'individual', 'Test Grille', '+21622770001') returning id",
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
      "insert into core.recipients (owner_account_id, name, phone_e164) values ($1, 'Destinataire Test', '+21620777002') returning id",
      [account],
    )
  ).rows[0].id as string;
  for (const [tracking, at] of [
    ["FG-M001-0083", "2026-12-01T10:00:00Z"],
    ["FG-M002-0083", "2027-01-05T10:00:00Z"],
  ])
    await q(
      `insert into core.orders (tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes,
         pickup_address_id, recipient_id, created_at, updated_at)
       values ($1, $2, $2, 'standard', 'cashPickup', 'sender', 10000, $3, $4, $5::timestamptz, $5::timestamptz)`,
      [tracking, account, address, recipient, at],
    );
  await migrate(db.url("fastgo_migrator"));
}, 120_000);
afterAll(async () => {
  await db?.stop();
});

describe("R206_T52 0083 on a database that already has prices", () => {
  it("R206_T52: one approved general grid per date, in order, with the whole snapshot of that date", async () => {
    const lists = await q(
      `select id, version, status, contract_id, created_by, approved_by, to_char(effective_on, 'YYYY-MM-DD') as day,
              valid_from, approved_at, created_at from core.price_lists order by version`,
    );
    const dates = ["2026-11-06T00:00:00.000Z", new Date(SECOND).toISOString()];
    expect(lists.rows).toHaveLength(2);
    lists.rows.forEach((l, i) => {
      expect(l).toMatchObject({
        version: i + 1,
        status: "approved",
        contract_id: null,
        created_by: null,
        approved_by: null,
        day: ["2026-11-06", "2027-01-01"][i],
      });
      for (const at of [l.valid_from, l.approved_at, l.created_at])
        expect((at as Date).toISOString()).toBe(dates[i]);
    });
    const rows = async (id: string) =>
      (
        await q(
          `select service_code || case when with_packaging then '+p' else '' end as k, millimes::int as m
             from core.prices where price_list_id = $1 order by 1`,
          [id],
        )
      ).rows.map((r) => [r.k, r.m]);
    const first = [
      ["express", 15000],
      ["express+p", 2000],
      ["scheduled", null],
      ["scheduled+p", null],
      ["standard", 10000],
      ["standard+p", 2000],
    ];
    expect(await rows(lists.rows[0].id)).toEqual(first);
    expect(await rows(lists.rows[1].id)).toEqual(
      first.map(([k, m]) => (k === "standard" ? [k, 11000] : [k, m])),
    );
  });

  it("R206_T52: every order made before 0083 remembers the general grid of its creation instant, and is not touched otherwise", async () => {
    const r = await q(
      `select l.version, o.updated_at = o.created_at as same from core.orders o join core.price_lists l on l.id = o.price_list_id
        order by o.tracking_number`,
    );
    expect(r.rows).toEqual([
      { version: 1, same: true },
      { version: 2, same: true },
    ]);
  });
});

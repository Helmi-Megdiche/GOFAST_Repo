import { cpSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../db/migrate.ts";
import { startTestDb, type TestDb } from "./harness.ts";

// GH-293 0046: a database that already has drivers on duty when the duty periods arrive. Dev data only (no staging or production database
// exists on 16 Dec 2026). A driver on duty gets one open period from `since`; a driver off duty gets none.
let db: TestDb;
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);
const SINCE = "2026-12-01T08:00:00.000Z";

beforeAll(async () => {
  const before = mkdtempSync(join(tmpdir(), "fastgo-mig-"));
  for (const f of readdirSync(MIGRATIONS_DIR))
    if (f.startsWith("R__") || (/^\d{4}_/.test(f) && f.slice(0, 4) < "0046"))
      cpSync(join(MIGRATIONS_DIR, f), join(before, f));
  db = await startTestDb({ migrationsDir: before });
  for (const [name, on] of [
    ["on", true],
    ["off", false],
  ] as const) {
    const id = (
      await q(
        `insert into core.accounts (kind, role, full_name) values ('staff', 'driver', $1) returning id`,
        [`Driver ${name}`],
      )
    ).rows[0].id as string;
    await q(`insert into core.driver_duty (driver_id, on_duty, since) values ($1, $2, $3)`, [
      id,
      on,
      on ? SINCE : null,
    ]);
  }
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

describe("GH-293 0046: drivers on duty before the duty periods", () => {
  it("BEFORE 0046 the periods table does not exist; applying 0046 gives the driver on duty an open period from `since`, and the other none", async () => {
    expect((await q(`select to_regclass('core.driver_duty_periods') as t`)).rows[0].t).toBeNull();
    expect(await migrate(db.url("fastgo_migrator"))).toEqual([
      "0046_driver_positions.sql",
      "0047_offer_timeout.sql", // GH-296: applies on top, with drivers on duty and missions already there
    ]);
    const rows = (
      await q(
        `select a.full_name, p.starts_at, p.ends_at from core.driver_duty_periods p join core.accounts a on a.id = p.driver_id`,
      )
    ).rows;
    expect(rows.map((r) => [r.full_name, r.starts_at.toISOString(), r.ends_at])).toEqual([
      ["Driver on", SINCE, null],
    ]);
    // the platform of a phone enrolled before is not known, and the position of the driver is none
    expect(
      (await q(`select count(*)::int as n from core.driver_duty where position_at is not null`))
        .rows[0].n,
    ).toBe(0);
  });
});

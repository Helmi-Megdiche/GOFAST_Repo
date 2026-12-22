import { cpSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../db/migrate.ts";
import { startTestDb, type TestDb } from "./harness.ts";

// MER6 (PRO-01): 0075 on a database that already holds merchants: the sign-up of 0005 wrote 'owner', which becomes 'admin'.
let db: TestDb;
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);

beforeAll(async () => {
  const before = mkdtempSync(join(tmpdir(), "fastgo-mig-"));
  for (const f of readdirSync(MIGRATIONS_DIR))
    if (f.startsWith("R__") || Number(f.slice(0, 4)) < 72)
      cpSync(join(MIGRATIONS_DIR, f), join(before, f));
  db = await startTestDb({ migrationsDir: before });
  await q(
    `select core.create_account('merchant', 'Commerce Fictif', '+21620700001', null, 'x', 'fr', 'Commerce Fictif')`,
  );
  await migrate(db.url("fastgo_migrator"));
}, 120_000);
afterAll(async () => {
  await db?.stop();
});

describe("PRO-01 0075 on a database that already has members", () => {
  it("PRO-01: the person who signed the company up becomes admin", async () => {
    expect((await q("select role, removed_at from core.company_members")).rows).toEqual([
      { role: "admin", removed_at: null },
    ]);
  });
});

import { cpSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../db/migrate.ts";
import { codMerchant, monthlyInvoice } from "./cod-seed.ts";
import { startTestDb, type TestDb } from "./harness.ts";

// XA2 (R204, R602): 0134 on a database that already has an invoice of 0. All data is fake.
let db: TestDb;
let zero: string;
let owed: string;
let before: Record<string, unknown>[];
const invoices = async () =>
  (await db.superClient.query("select * from gestion.invoices order by total_millimes"))
    .rows as Record<string, unknown>[];

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "fastgo-mig-"));
  for (const f of readdirSync(MIGRATIONS_DIR))
    if (f.startsWith("R__") || Number(f.slice(0, 4)) < 134)
      cpSync(join(MIGRATIONS_DIR, f), join(dir, f));
  db = await startTestDb({ migrationsDir: dir });
  const m = await codMerchant(db);
  zero = (await monthlyInvoice(db, m, { total: 0, dueOn: "2026-11-30" })).id;
  owed = (await monthlyInvoice(db, m, { total: 500, dueOn: "2026-11-30" })).id;
  before = await invoices();
  await migrate(db.url("fastgo_migrator"));
}, 120_000);
afterAll(async () => {
  await db?.stop();
});

describe("R204 R602 0134 on a database with an invoice of 0", () => {
  it("R204 R602: the invoice of 0 becomes paid, nothing else of it changes, and an invoice with something due stays unpaid", async () => {
    expect(before).toMatchObject([
      { id: zero, status: "unpaid" },
      { id: owed, status: "unpaid" },
    ]);
    expect(await invoices()).toEqual([{ ...before[0], status: "paid" }, before[1]]);
  });
});

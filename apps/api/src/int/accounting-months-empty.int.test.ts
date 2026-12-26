import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { account, asApp } from "./cash-seed.ts";
import { startTestDb, type TestDb } from "./harness.ts";

// GES-05, #649: the month to close over a ledger with no entry at all. Its own database, since any seeded money would give it a month.

let testDb: TestDb;

beforeAll(async () => {
  testDb = await startTestDb();
});

afterAll(async () => {
  await testDb?.stop();
});

describe("GES-05 an empty ledger", () => {
  it("GES-05 every reading role reads no month to close and no closing", async () => {
    for (const role of ["accountant", "management", "operations", "admin"]) {
      const user = await account(testDb, role);
      const rows = await asApp(
        testDb,
        { user, role },
        "select gestion.accounting_months('2026-02-01T09:00:00Z', 24) as v",
      );
      expect([role, rows[0]!.v]).toEqual([
        role,
        { closed_through: null, next: null, closings: [] },
      ]);
    }
  });
});

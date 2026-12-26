import { afterAll, beforeAll, expect, it } from "vitest";
import { startTestDb, type TestDb } from "./harness.ts";
import { overlaps } from "./pg-guard.ts";

let db: TestDb;
beforeAll(async () => {
  db = await startTestDb();
});
afterAll(() => db.stop());

/** What the guard found during `run`; the file itself must stay green. */
async function seen(run: () => Promise<unknown>): Promise<number> {
  await run();
  return overlaps.splice(0).length;
}

it("#679: the guard sees two queries at once on one connection, which pg 8 does not even warn about", async () => {
  const q = (text: string) => db.superClient.query(text);
  expect(await seen(() => Promise.all([q("select 1"), q("select 2")]))).toBe(1);
  expect(await seen(() => Promise.all([q("select 1"), q("select 2"), q("select 3")]))).toBe(2);
});

it("#679: queries in order pass, also a rollback right after a query that failed", async () => {
  const q = (text: string) => db.superClient.query(text);
  const inOrder = async () => {
    await q("begin");
    await q("select 1/0").catch(() => q("rollback"));
    await q("select 1");
  };
  expect(await seen(inOrder)).toBe(0);
});

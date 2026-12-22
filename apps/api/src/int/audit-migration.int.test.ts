import { cpSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../db/migrate.ts";
import { startTestDb, type TestDb } from "./harness.ts";

// ADM1 (R805): 0080 on a database whose audit log already holds entries: they get their fingerprint, and the guards are back.
let db: TestDb;
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);

beforeAll(async () => {
  const before = mkdtempSync(join(tmpdir(), "fastgo-mig-"));
  for (const f of readdirSync(MIGRATIONS_DIR))
    if (f.startsWith("R__") || Number(f.slice(0, 4)) < 80)
      cpSync(join(MIGRATIONS_DIR, f), join(before, f));
  db = await startTestDb({ migrationsDir: before });
  await q(
    `insert into gestion.audit_events (action, entity, entity_id) values ('old.one', 'order', '1'), ('old.two', 'order', null)`,
  );
  await migrate(db.url("fastgo_migrator"));
}, 120_000);
afterAll(async () => {
  await db?.stop();
});

describe("T49 0080 on a log that already has entries", () => {
  it("T49 R805: the old entries get the fingerprint of their content", async () => {
    const r = await q(
      `select fingerprint = gestion.audit_fingerprint(id, at, actor_id, actor_role, action, entity, entity_id, details, request_id) as ok
         from gestion.audit_events`,
    );
    expect(r.rows).toEqual([{ ok: true }, { ok: true }]);
  });

  it("T49 R805: the append-only trigger and the forced RLS are back after the backfill", async () => {
    await expect(q("update gestion.audit_events set action = 'x'")).rejects.toThrow(/append-only/);
    const t = await q(
      `select relrowsecurity as rls, relforcerowsecurity as force from pg_class where oid = 'gestion.audit_events'::regclass`,
    );
    expect(t.rows).toEqual([{ rls: true, force: true }]);
  });
});

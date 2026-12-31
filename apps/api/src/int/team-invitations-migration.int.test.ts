import { cpSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../db/migrate.ts";
import { startTestDb, type TestDb } from "./harness.ts";

// SEC2 (PRO-01, R101, R105): 0214 on a database whose companies already invited people, when an invitation made an account at once.
let db: TestDb;
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);
let seq = 0;
const ids: Record<string, string> = {};
let company = "";
let twoAdmins = "";

async function person(
  name: string,
  over: { used?: string; invited?: boolean; role?: string; company?: string },
) {
  const id = (
    await q(
      `insert into core.accounts (kind, role, full_name, phone_e164, email) values ('merchant', 'merchant', $1, $2, $3) returning id`,
      [name, `+216208800${String(++seq).padStart(2, "0")}`, `${name}@example.test`],
    )
  ).rows[0].id as string;
  await q("insert into core.company_members (company_id, account_id, role) values ($1, $2, $3)", [
    over.company ?? company,
    id,
    over.role ?? "user",
  ]);
  if (over.used) await q(`update core.accounts set ${over.used} where id = $1`, [id]);
  if (over.invited)
    await q(
      "insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id) values ($1, 'merchant', 'team.member_invited', 'account', $2)",
      [ids.admin, id],
    );
  ids[name] = id;
}

beforeAll(async () => {
  const before = mkdtempSync(join(tmpdir(), "fastgo-mig-"));
  for (const f of readdirSync(MIGRATIONS_DIR))
    if (f.startsWith("R__") || Number(f.slice(0, 4)) < 214)
      cpSync(join(MIGRATIONS_DIR, f), join(before, f));
  db = await startTestDb({ migrationsDir: before });
  const newCompany = async () =>
    (await q("insert into core.companies (legal_name) values ('Societe Fictive') returning id"))
      .rows[0].id as string;
  company = await newCompany();
  await person("admin", { used: "password_hash = 'x'", role: "admin" });
  await person("waiting", { invited: true, role: "admin" });
  await person("joined", { invited: true, used: "password_hash = 'x'" });
  await person("google", { invited: true, used: "google_sub = 'g-1'" });
  await person("proved", { invited: true, used: "phone_verified_at = now()" });
  await person("madeByStaff", {});
  const oneAdmin = await newCompany();
  await person("onlyAdmin", { invited: true, role: "admin", company: oneAdmin });
  await person("colleague", { used: "password_hash = 'x'", company: oneAdmin });
  twoAdmins = await newCompany();
  for (const name of ["firstAdmin", "secondAdmin"])
    await person(name, { invited: true, role: "admin", company: twoAdmins });
  await q(
    `insert into core.idempotency_keys (scope, account_id, fingerprint, token, locked_until, expires_at, status, response_status, body)
     values ('s', $1, 'f', gen_random_uuid(), now(), now() + interval '1 day', 'done', 201, jsonb_build_object('account_id', $2::text, 'name', 'waiting'))`,
    [company, ids.waiting],
  );
  await migrate(db.url("fastgo_migrator"));
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

describe("SEC2 PRO-01: the invitations made before 0214", () => {
  it("SEC2 PRO-01 R105: one never used becomes an invitation of 7 days, and its account is erased", async () => {
    const rows = (
      await q(
        "select company_id, name, phone_e164, email, role, invited_by, expires_at - created_at = interval '7 days' as week, canceled_at from core.team_invitations where company_id = $1",
        [company],
      )
    ).rows;
    expect(rows).toEqual([
      {
        company_id: company,
        name: "waiting",
        phone_e164: "+21620880002",
        email: "waiting@example.test",
        role: "admin",
        invited_by: ids.admin,
        week: true,
        canceled_at: null,
      },
    ]);
    const a = (
      await q(
        "select status, full_name, phone_e164, email, closed_at is not null as closed from core.accounts where id = $1",
        [ids.waiting],
      )
    ).rows[0];
    expect(a).toEqual({
      status: "closed",
      full_name: null,
      phone_e164: null,
      email: null,
      closed: true,
    });
    expect(
      (
        await q(
          "select removed_at is not null as gone from core.company_members where account_id = $1",
          [ids.waiting],
        )
      ).rows,
    ).toEqual([{ gone: true }]);
    expect(
      (await q("select 1 from core.idempotency_keys where body ->> 'name' = 'waiting'")).rowCount,
    ).toBe(0);
  });

  it("SEC2 PRO-01: a used one stays, and so does an account staff made", async () => {
    for (const name of ["admin", "joined", "google", "proved", "madeByStaff"]) {
      const r = await q(
        "select a.status, a.full_name, m.removed_at from core.accounts a join core.company_members m on m.account_id = a.id where a.id = $1",
        [ids[name]],
      );
      expect(r.rows, name).toEqual([{ status: "active", full_name: name, removed_at: null }]);
    }
  });

  it("SEC2 PRO-01 EX12: the only current admin of a company stays an account, even one never used", async () => {
    const r = await q(
      "select a.status, a.full_name, m.role, m.removed_at from core.accounts a join core.company_members m on m.account_id = a.id where a.id = $1",
      [ids.onlyAdmin],
    );
    expect(r.rows).toEqual([
      { status: "active", full_name: "onlyAdmin", role: "admin", removed_at: null },
    ]);
  });

  it("SEC2 PRO-01 EX12: of two admins never used, one stays and the other is invited", async () => {
    const admins = await q(
      "select 1 from core.accounts a join core.company_members m on m.account_id = a.id where m.company_id = $1 and m.removed_at is null and a.status = 'active'",
      [twoAdmins],
    );
    const invited = await q(
      "select role from core.team_invitations where company_id = $1 and canceled_at is null",
      [twoAdmins],
    );
    expect([admins.rowCount, invited.rows]).toEqual([1, [{ role: "admin" }]]);
  });

  it("SEC2 R805: the row-level security of the audit log is forced again", async () => {
    const r = await q(
      "select relrowsecurity as rls, relforcerowsecurity as force from pg_class where oid = 'gestion.audit_events'::regclass",
    );
    expect(r.rows).toEqual([{ rls: true, force: true }]);
  });
});

import { writeFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Db } from "../db/index.ts";
import type { Actor } from "../http/session.ts";
import { listAddressesQuery, listRecipientsQuery } from "../me/me.repo.ts";
import { seedMerchants, startTestDb, type TestDb } from "./harness.ts";

// GH-122 review S1: the list routes of the address book must use the owner indexes, with the rows of other tenants in the tables.
// Every order adds 2 or 3 address rows, so these tables grow fast. The RLS policies once called core.owns(), which is never inlined,
// so each list scanned both tables for all tenants. The plans are read as fastgo_app, through the same statements the routes run.
let db: TestDb;
let app: Db;
let merchant: Actor;
let individual: Actor;
const OTHER_ROWS = 4000;
const plan = async (actor: Actor, statement: ReturnType<typeof sql>): Promise<string> =>
  app.withActor(actor, async (tx) => {
    const rows = (
      await tx.execute(sql`explain (analyze, costs off, timing off, summary off) ${statement}`)
    ).rows as Array<Record<string, string>>;
    return rows.map((r) => r["QUERY PLAN"]).join("\n");
  });

beforeAll(async () => {
  db = await startTestDb();
  const ids = await seedMerchants(db);
  merchant = { userId: ids.userA, accountId: ids.companyA, role: "merchant" };
  const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);
  // Rows of ten other companies (the plan must not read them), and a handful of the merchant's own.
  await q(
    "insert into core.companies (legal_name) select 'Autre ' || g from generate_series(1, 10) g",
  );
  await q(
    `insert into core.addresses (owner_company_id, line, landmark, archived_at)
     select (select id from core.companies where legal_name = 'Autre ' || (1 + g % 10)), 'Rue ' || g, '', null from generate_series(1, $1::int) g`,
    [OTHER_ROWS],
  );
  await q(
    `insert into core.recipients (owner_company_id, name, phone_e164, address_id)
     select a.owner_company_id, 'Dest ' || a.line, '+21620000099', a.id from core.addresses a where a.line like 'Rue %' and a.owner_company_id <> $1 limit $2`,
    [ids.companyA, OTHER_ROWS / 2],
  );
  for (let i = 0; i < 5; i++)
    await q("insert into core.addresses (owner_company_id, line) values ($1, $2)", [
      ids.companyA,
      `Ma rue ${i}`,
    ]);
  for (let i = 0; i < 3; i++) {
    const own = (
      await q("insert into core.addresses (owner_company_id, line) values ($1, $2) returning id", [
        ids.companyA,
        `Rue du destinataire ${i}`,
      ])
    ).rows[0].id;
    await q(
      "insert into core.recipients (owner_company_id, name, phone_e164, address_id) values ($1, $2, '+21620000098', $3)",
      [ids.companyA, `Mon destinataire ${i}`, own],
    );
  }
  // An individual customer, with other customers' rows (owned by accounts) in the same tables
  const person = (
    await q(
      "insert into core.accounts (kind, role, full_name, phone_e164) values ('customer', 'individual', 'Client Plan', '+21620000090') returning id",
    )
  ).rows[0].id as string;
  individual = { userId: person, accountId: person, role: "individual" };
  await q(
    "insert into core.accounts (kind, role, full_name, phone_e164) select 'customer', 'individual', 'Autre ' || g, '+2162000' || lpad((100 + g)::text, 4, '0') from generate_series(1, 10) g",
  );
  await q(
    `insert into core.addresses (owner_account_id, line)
     select (select id from core.accounts where full_name = 'Autre ' || (1 + g % 10)), 'Rue client ' || g from generate_series(1, $1::int) g`,
    [OTHER_ROWS],
  );
  await q(
    `insert into core.recipients (owner_account_id, name, phone_e164, address_id)
     select a.owner_account_id, 'Dest ' || a.line, '+21620000097', a.id from core.addresses a where a.line like 'Rue client %' limit $1`,
    [OTHER_ROWS / 2],
  );
  for (let i = 0; i < 4; i++)
    await q("insert into core.addresses (owner_account_id, line) values ($1, $2)", [
      person,
      `Ma rue perso ${i}`,
    ]);
  for (let i = 0; i < 2; i++) {
    const own = (
      await q("insert into core.addresses (owner_account_id, line) values ($1, $2) returning id", [
        person,
        `Rue perso destinataire ${i}`,
      ])
    ).rows[0].id;
    await q(
      "insert into core.recipients (owner_account_id, name, phone_e164, address_id) values ($1, $2, '+21620000096', $3)",
      [person, `Mon destinataire perso ${i}`, own],
    );
  }
  await q("analyze core.addresses");
  await q("analyze core.recipients");
  app = new Db(db.url("fastgo_app"), 2);
}, 180_000);
afterAll(async () => {
  await app?.close();
  await db?.stop();
});

/** The rows a scan of `table` returned, summed over its scans in the plan text. */
const rowsRead = (text: string, table: string) =>
  text.split("\n").reduce((n, line) => {
    const m = line.includes(` on ${table} `) ? /\(actual rows=(\d+)/.exec(line) : null;
    return n + (m ? Number(m[1]) : 0);
  }, 0);

describe("GH-122 S1: the lists read the rows of the caller, not the tables", () => {
  it("GET /me/addresses: owner index on addresses, no sequential scan of either table", async () => {
    const text = await plan(merchant, listAddressesQuery(merchant));
    if (process.env.FG_PLAN_OUT) writeFileSync(process.env.FG_PLAN_OUT, text); // for the review: the plan as text
    expect(text).not.toMatch(/Seq Scan on addresses/);
    expect(text).not.toMatch(/Seq Scan on recipients/);
    expect(text).toMatch(/addresses_owner_company/);
    expect(rowsRead(text, "addresses")).toBeLessThan(100); // the caller's 5 rows, never the 4000 of the others
  });
  it("GET /me/recipients: owner index on recipients, no sequential scan of either table", async () => {
    const text = await plan(merchant, listRecipientsQuery(merchant));
    if (process.env.FG_PLAN_OUT_R) writeFileSync(process.env.FG_PLAN_OUT_R, text);
    expect(text).not.toMatch(/Seq Scan on recipients/);
    expect(text).not.toMatch(/Seq Scan on addresses/);
  });

  it("an individual customer: GET /me/addresses uses addresses_owner_account, no sequential scan", async () => {
    const text = await plan(individual, listAddressesQuery(individual));
    expect(text).not.toMatch(/Seq Scan on addresses/);
    expect(text).not.toMatch(/Seq Scan on recipients/);
    expect(text).toMatch(/addresses_owner_account/);
    expect(rowsRead(text, "addresses")).toBeLessThan(100);
  });
  it("an individual customer: GET /me/recipients uses recipients_owner_account, no sequential scan", async () => {
    const text = await plan(individual, listRecipientsQuery(individual));
    expect(text).not.toMatch(/Seq Scan on recipients/);
    expect(text).not.toMatch(/Seq Scan on addresses/);
    expect(text).toMatch(/recipients_owner_account/);
  });
});

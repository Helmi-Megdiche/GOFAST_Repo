import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Db } from "../db/index.ts";
import type { Actor } from "../http/session.ts";
import { expectDbError, seedMerchants, startTestDb, type TestDb } from "./harness.ts";

// GH-122 (0014): what the app login may change in the address book, checked as fastgo_app (RV-21, RV-20 in the database).

let db: TestDb;
let app: Db;
let ids: Awaited<ReturnType<typeof seedMerchants>>;
const person = randomUUID();
const merchantA: Actor = { userId: "", accountId: "", role: "merchant" };
const individual: Actor = { userId: person, accountId: person, role: "individual" };
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);

beforeAll(async () => {
  db = await startTestDb();
  ids = await seedMerchants(db);
  merchantA.userId = ids.userA;
  merchantA.accountId = ids.companyA;
  await q(
    "insert into core.accounts (id, kind, role, full_name, phone_e164) values ($1, 'customer', 'individual', 'Client Test', '+21620000003')",
    [person],
  );
  app = new Db(db.url("fastgo_app"), 4);
});
afterAll(async () => {
  await app?.close();
  await db?.stop();
});

const newAddress = async (owner: "account" | "company", line = "Rue du Carnet") =>
  (
    await q(
      `insert into core.addresses (owner_${owner}_id, line, landmark, label) values ($1, $2, 'près du café', 'Maison') returning id`,
      [owner === "account" ? person : ids.companyA, line],
    )
  ).rows[0].id as string;
const newRecipient = async (owner: "account" | "company", addressId: string) =>
  (
    await q(
      `insert into core.recipients (owner_${owner}_id, name, phone_e164, address_id) values ($1, 'Destinataire Carnet', '+21620000050', $2) returning id`,
      [owner === "account" ? person : ids.companyA, addressId],
    )
  ).rows[0].id as string;
const addressRow = async (id: string) =>
  (await q("select * from core.addresses where id = $1", [id])).rows[0];
const recipientRow = async (id: string) =>
  (await q("select * from core.recipients where id = $1", [id])).rows[0];
const update = (actor: Actor, text: ReturnType<typeof sql>) =>
  app.withActor(actor, (tx) => tx.execute(text));

describe("GH-122 RV-21: the app changes only the columns of the address book that a person edits", () => {
  const PROTECTED_ADDRESS: Array<[string, ReturnType<typeof sql>]> = [
    ["owner_account_id", sql`owner_account_id = null`],
    ["owner_company_id", sql`owner_company_id = gen_random_uuid()`],
    ["zone_id", sql`zone_id = null`],
    ["is_pickup_point", sql`is_pickup_point = true`],
    ["created_at", sql`created_at = now() - interval '1 day'`],
    ["id", sql`id = gen_random_uuid()`],
  ];
  it("refuses every other column of core.addresses, and the row is read back unchanged", async () => {
    const id = await newAddress("company");
    const before = await addressRow(id);
    for (const [column, set] of PROTECTED_ADDRESS) {
      await expectDbError(
        update(merchantA, sql`update core.addresses set ${set} where id = ${id}::uuid`),
        /permission denied/,
      );
      expect([column, await addressRow(id)]).toEqual([column, before]);
    }
  });

  it("refuses every other column of core.recipients, and the row is read back unchanged", async () => {
    const id = await newRecipient("company", await newAddress("company"));
    const before = await recipientRow(id);
    for (const [column, set] of [
      ["owner_account_id", sql`owner_account_id = ${person}::uuid`],
      ["owner_company_id", sql`owner_company_id = null`],
      ["address_id", sql`address_id = null`], // a recipient keeps its own address row: nothing in the app re-points it (RV-21)
      ["created_at", sql`created_at = now() - interval '1 day'`],
      ["id", sql`id = gen_random_uuid()`],
    ] as const) {
      await expectDbError(
        update(merchantA, sql`update core.recipients set ${set} where id = ${id}::uuid`),
        /permission denied/,
      );
      expect([column, await recipientRow(id)]).toEqual([column, before]);
    }
  });

  it("still lets the owner change the columns of the book: label, line, landmark, location (CMD-02) and archived_at; name, phone, locale and archived_at", async () => {
    const address = await newAddress("account");
    const recipient = await newRecipient("account", address);
    await update(
      individual,
      sql`update core.addresses set label = 'Bureau', line = 'Rue Neuve', landmark = 'à droite' where id = ${address}::uuid`,
    );
    expect(await addressRow(address)).toMatchObject({
      label: "Bureau",
      line: "Rue Neuve",
      landmark: "à droite",
    });
    await update(
      individual,
      sql`update core.addresses set location = 'SRID=4326;POINT(10.2 36.8)'::public.geography where id = ${address}::uuid`,
    );
    expect((await addressRow(address)).location).not.toBeNull();
    await update(
      individual,
      sql`update core.recipients set name = 'Nouveau Nom', phone_e164 = '+21620000051', locale = 'en' where id = ${recipient}::uuid`,
    );
    expect(await recipientRow(recipient)).toMatchObject({
      name: "Nouveau Nom",
      phone_e164: "+21620000051",
      address_id: address,
      locale: "en",
    });
    await update(
      individual,
      sql`update core.recipients set archived_at = now() where id = ${recipient}::uuid`,
    );
    await update(
      individual,
      sql`update core.addresses set archived_at = now() where id = ${address}::uuid`,
    );
    expect((await recipientRow(recipient)).archived_at).not.toBeNull();
    expect((await addressRow(address)).archived_at).not.toBeNull();
  });
});

describe("GH-122 RV-20: an archived row cannot be edited, or brought back, through the app", () => {
  it("an update of an archived address changes no row and the row is unchanged; the same for a recipient", async () => {
    const address = await newAddress("account");
    const recipient = await newRecipient("account", address);
    await q("update core.addresses set archived_at = now() where id = $1", [address]);
    await q("update core.recipients set archived_at = now() where id = $1", [recipient]);
    const [a0, r0] = [await addressRow(address), await recipientRow(recipient)];
    for (const text of [
      sql`update core.addresses set line = 'changée' where id = ${address}::uuid`,
      sql`update core.addresses set archived_at = null where id = ${address}::uuid`,
    ])
      expect((await update(individual, text)).rowCount).toBe(0);
    for (const text of [
      sql`update core.recipients set name = 'changé' where id = ${recipient}::uuid`,
      sql`update core.recipients set archived_at = null where id = ${recipient}::uuid`,
    ])
      expect((await update(individual, text)).rowCount).toBe(0);
    expect(await addressRow(address)).toEqual(a0);
    expect(await recipientRow(recipient)).toEqual(r0);
  });
});

describe("GH-122 rights (own data, else 404): a recipient cannot point at the address of another owner", () => {
  it("an insert is refused by the policy; an update of address_id is refused by the grant (no column right), and the row is unchanged", async () => {
    const mine = await newAddress("account");
    const theirs = await newAddress("company");
    const recipient = await newRecipient("account", mine);
    const before = await recipientRow(recipient);
    await expectDbError(
      update(
        individual,
        sql`update core.recipients set address_id = ${theirs}::uuid where id = ${recipient}::uuid`,
      ),
      /permission denied/,
    );
    expect(await recipientRow(recipient)).toEqual(before);
    await expectDbError(
      update(
        individual,
        sql`insert into core.recipients (owner_account_id, name, phone_e164, address_id) values (${person}::uuid, 'X', '+21620000052', ${theirs}::uuid)`,
      ),
      /row-level security/,
    );
  });
});

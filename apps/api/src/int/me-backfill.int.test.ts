import { cpSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Db } from "../db/index.ts";
import { MIGRATIONS_DIR, migrate } from "../db/migrate.ts";
import type { Actor } from "../http/session.ts";
import { MeRepo } from "../me/me.repo.ts";
import { seedMerchants, startTestDb, type TestDb } from "./harness.ts";

// GH-122 (0014 backfill): a database that already holds orders made the OLD way (before 0014): the pickup address unarchived, and with
// save: true ONE recipient row and ONE address row shared by the order and the book. 0014 gives those orders the new shape (RV-24).
let db: TestDb;
let app: Db;
let repo: MeRepo;
let ids: Awaited<ReturnType<typeof seedMerchants>>;
let merchant: Actor;
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);
const orderIds: { saved: string; plain: string } = { saved: "", plain: "" };
let sharedRecipient = "";
let sharedAddress = "";
let pickup = "";
let copyId = "";

/** The OLD shape, written as the code before GH-122 wrote it (as the superuser: no RLS). */
const address = async (line: string, archived = false, createdDaysAgo = 0) =>
  (
    await q(
      `insert into core.addresses (owner_company_id, line, landmark, archived_at, created_at) values ($1, $2, 'près de la poste', ${archived ? "now()" : "null"}, now() - ($3 || ' days')::interval) returning id`,
      [ids.companyA, line, String(createdDaysAgo)],
    )
  ).rows[0].id as string;
const recipient = async (
  name: string,
  addressId: string | null,
  archived = false,
  createdDaysAgo = 0,
) =>
  (
    await q(
      `insert into core.recipients (owner_company_id, name, phone_e164, address_id, locale, archived_at, created_at)
       values ($1, $2, '+21620000071', $3, 'ar', ${archived ? "now()" : "null"}, now() - ($4 || ' days')::interval) returning id`,
      [ids.companyA, name, addressId, String(createdDaysAgo)],
    )
  ).rows[0].id as string;
const order = async (tracking: string, pickupId: string, recipientId: string) =>
  (
    await q(
      `insert into core.orders (tracking_number, owner_company_id, service, payment_mode, freight_payer, total_millimes, pickup_address_id, recipient_id)
       values ($1, $2, 'standard', 'cashPickup', 'sender', 0, $3, $4) returning id`,
      [tracking, ids.companyA, pickupId, recipientId],
    )
  ).rows[0].id as string;

/** What an order reads: its recipient and delivery address, and its pickup address, by the ids the order holds. */
const orderView = async (orderId: string) =>
  (
    await q(
      `select o.tracking_number, r.name, r.phone_e164, r.locale, ra.line as delivery_line, ra.landmark as delivery_landmark,
              pa.line as pickup_line, pa.landmark as pickup_landmark
         from core.orders o
         join core.recipients r on r.id = o.recipient_id
         left join core.addresses ra on ra.id = r.address_id
         join core.addresses pa on pa.id = o.pickup_address_id
        where o.id = $1`,
      [orderId],
    )
  ).rows[0];

beforeAll(async () => {
  const before = mkdtempSync(join(tmpdir(), "fastgo-mig-"));
  for (const f of readdirSync(MIGRATIONS_DIR))
    if (f.startsWith("R__") || /^00(0\d|1[0-2])_/.test(f))
      cpSync(join(MIGRATIONS_DIR, f), join(before, f));
  db = await startTestDb({ migrationsDir: before });
  ids = await seedMerchants(db);
  merchant = { userId: ids.userA, accountId: ids.companyA, role: "merchant" };

  pickup = await address("Rue du Départ", false, 5); // unarchived: the old code left it so
  sharedAddress = await address("Avenue de la Livraison", false, 4);
  sharedRecipient = await recipient("Destinataire Ancien", sharedAddress, false, 3); // save: true, shared with the order
  orderIds.saved = await order("FG-BKF1-0001", pickup, sharedRecipient);
  const plainPickup = await address("Rue du Départ 2");
  const plainAddress = await address("Rue Seule", true);
  const plainRecipient = await recipient("Destinataire Seul", plainAddress, true); // save: false: already archived
  orderIds.plain = await order("FG-BKF1-0002", plainPickup, plainRecipient);

  app = new Db(db.url("fastgo_app"), 4);
  repo = new MeRepo(app);
}, 120_000);
afterAll(async () => {
  await app?.close();
  await db?.stop();
});

describe("GH-122 0014 backfill: orders made before 0014", () => {
  let viewBefore: unknown;
  let viewPlainBefore: unknown;
  let applied: string[];

  it("BEFORE 0014: the old shape is really there (the pickup is in the book, the recipient is shared)", async () => {
    expect(
      (await q("select archived_at from core.addresses where id = $1", [pickup])).rows[0]
        .archived_at,
    ).toBeNull();
    expect(
      (await q("select archived_at from core.recipients where id = $1", [sharedRecipient])).rows[0]
        .archived_at,
    ).toBeNull();
    viewBefore = await orderView(orderIds.saved);
    viewPlainBefore = await orderView(orderIds.plain);
    expect((await repo.listAddresses(merchant)).map((a) => a.text)).toContain("Rue du Départ");
  });

  it("applies every migration after 0012 (0013, the staff second factor, 0014, and whatever comes later) to it, in order", async () => {
    applied = await migrate(db.url("fastgo_migrator"));
    // The list is read from the folder, so a later migration (0015, ...) does not make this test lie.
    const after = readdirSync(MIGRATIONS_DIR)
      .filter((f) => /^\d{4}_.+\.sql$/.test(f) && f.slice(0, 4) > "0012")
      .sort();
    expect(after).toContain("0014_address_book.sql");
    expect(applied).toEqual(after);
  });

  it("the orders read exactly the same", async () => {
    expect(await orderView(orderIds.saved)).toEqual(viewBefore);
    expect(await orderView(orderIds.plain)).toEqual(viewPlainBefore);
  });

  it("the order's own rows are archived, the pickup address too", async () => {
    for (const [table, id] of [
      ["recipients", sharedRecipient],
      ["addresses", sharedAddress],
      ["addresses", pickup],
    ] as const) {
      expect(
        (await q(`select archived_at from core.${table} where id = $1`, [id])).rows[0].archived_at,
        `${table} ${id}`,
      ).not.toBeNull();
    }
  });

  it("the book and the recipient list show ONE copy each, and the pickup is no longer in the book", async () => {
    const recipients = await repo.listRecipients(merchant);
    expect(recipients).toHaveLength(1);
    expect(recipients[0]).toMatchObject({
      name: "Destinataire Ancien",
      phone: "+21620000071",
      locale: "ar",
      address: "Avenue de la Livraison",
      landmark: "près de la poste",
    });
    expect(recipients[0]!.id).not.toBe(sharedRecipient);
    copyId = recipients[0]!.id;
    const addresses = (await repo.listAddresses(merchant)).map((a) => a.text);
    expect(addresses).not.toContain("Rue du Départ");
    expect(addresses).not.toContain("Avenue de la Livraison");
  });

  it("RV-24: editing and deleting the copy leaves the order unchanged", async () => {
    const [copy] = await repo.listRecipients(merchant);
    const patched = await repo.updateRecipient(merchant, copy!.id, {
      name: "Autre Nom",
      phone: "+21620000072",
      address: "Ailleurs",
      landmark: "x",
      locale: null,
    });
    expect(patched).not.toBeNull();
    expect(await orderView(orderIds.saved)).toEqual(viewBefore);
    expect(await repo.archiveRecipient(merchant, copy!.id, new Date())).toBe(true);
    expect(await orderView(orderIds.saved)).toEqual(viewBefore);
  });

  it("an order's old pickup address cannot be edited or archived from the book any more", async () => {
    expect(
      await repo.updateAddress(merchant, pickup, { label: "", text: "changé", landmark: "" }),
    ).toBeNull();
    expect(await orderView(orderIds.saved)).toEqual(viewBefore);
  });

  it("row-level security is forced again on the three tables after the migration", async () => {
    const r = await q(
      "select relname from pg_class where relname in ('addresses','recipients','orders') and relnamespace = 'core'::regnamespace and not relforcerowsecurity",
    );
    expect(r.rows).toEqual([]);
  });

  it("calling the function again is a no-op: it returns 0 and no row changes", async () => {
    const count = async () =>
      (
        await q(
          "select (select count(*) from core.addresses) as a, (select count(*) from core.recipients) as r, (select count(*) from core.addresses where archived_at is null) as ua, (select count(*) from core.recipients where archived_at is null) as ur",
        )
      ).rows[0];
    const before = await count();
    expect((await q("select core.address_book_backfill() as n")).rows[0].n).toBe(0);
    expect(await count()).toEqual(before);
  });

  it("the saved copy keeps the created_at of the row it was copied from (the list order does not change)", async () => {
    // the original recipient was made 3 days ago and its address 4 days ago; the copy is dated the same, not now()
    const x = (
      await q(
        `select r.created_at as r_at, a.created_at as a_at, o.created_at as src_r_at, oa.created_at as src_a_at
           from core.recipients r join core.addresses a on a.id = r.address_id, core.recipients o, core.addresses oa
          where r.id = $1 and o.id = $2 and oa.id = $3`,
        [copyId, sharedRecipient, sharedAddress],
      )
    ).rows[0];
    expect(new Date(x.r_at).getTime()).toBe(new Date(x.src_r_at).getTime());
    expect(new Date(x.a_at).getTime()).toBe(new Date(x.src_a_at).getTime());
    expect(Date.now() - new Date(x.r_at).getTime()).toBeGreaterThan(2 * 86_400_000); // it is not now()
  });

  it("the app login cannot call the backfill", async () => {
    const client = new pg.Client({ connectionString: db.url("fastgo_app") });
    await client.connect();
    try {
      await expect(client.query("select core.address_book_backfill()")).rejects.toThrow(
        /permission denied/,
      );
    } finally {
      await client.end();
    }
  });

  it("after a rollback of the code, rows of the old shape written AGAIN are fixed by a second call", async () => {
    const pickup2 = await address("Rue du Départ rollback");
    const shared2Address = await address("Avenue rollback");
    const shared2 = await recipient("Destinataire Rollback", shared2Address);
    const noAddress = await recipient("Sans adresse", null);
    const o2 = await order("FG-BKF1-0003", pickup2, shared2);
    const o3 = await order("FG-BKF1-0004", await address("Rue sans adresse"), noAddress);
    const [v2, v3] = [await orderView(o2), await orderView(o3)];
    const listBefore = (await repo.listRecipients(merchant)).length;
    // the old code's shape is back: the book would edit the order
    expect((await repo.listAddresses(merchant)).map((a) => a.text)).toContain(
      "Rue du Départ rollback",
    );

    expect((await q("select core.address_book_backfill() as n")).rows[0].n).toBe(1); // one copy: the recipient with no address gets none

    expect(await orderView(o2)).toEqual(v2);
    expect(await orderView(o3)).toEqual(v3);
    expect((await repo.listAddresses(merchant)).map((a) => a.text)).not.toContain(
      "Rue du Départ rollback",
    );
    const recipients = await repo.listRecipients(merchant);
    expect(recipients).toHaveLength(listBefore); // the shared row left the list, its copy joined it
    expect(recipients.filter((r) => r.name === "Destinataire Rollback")).toHaveLength(1);
    expect(recipients.some((r) => r.name === "Sans adresse")).toBe(false);
    expect(
      (await q("select archived_at from core.recipients where id = $1", [noAddress])).rows[0]
        .archived_at,
    ).not.toBeNull();
    expect(
      (await q("select count(*) as n from core.recipients where name = 'Sans adresse'")).rows[0].n,
    ).toBe("1"); // no copy of it
    expect((await q("select core.address_book_backfill() as n")).rows[0].n).toBe(0);
  });

  it("row-level security is forced again on the three tables after every call", async () => {
    const r = await q(
      "select relname from pg_class where relname in ('addresses','recipients','orders') and relnamespace = 'core'::regnamespace and not relforcerowsecurity",
    );
    expect(r.rows).toEqual([]);
  });
});

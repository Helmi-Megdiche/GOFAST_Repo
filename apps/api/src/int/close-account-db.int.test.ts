import { randomUUID } from "node:crypto";
import { FINAL_ORDER_STATES } from "@fastgo/domain";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Db } from "../db/index.ts";
import type { Actor } from "../http/session.ts";
import { expectDbError, seedMerchants, startTestDb, type TestDb } from "./harness.ts";

// GH-23 (0016, R105): core.close_account() and what it leaves in the database. Test first: each test names the mutation that makes it
// fail (RV-12). The HTTP side (sign-in after the close, the scan of every column, the races on the real writers) is in close-account.int.test.ts.

let db: TestDb;
let ids: Awaited<ReturnType<typeof seedMerchants>>;
const opened: Db[] = [];
const open = (role: "fastgo_app" | "fastgo_worker" | "fastgo_readonly") => {
  const d = new Db(db.url(role), 4);
  opened.push(d);
  return d;
};
let app: Db;
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);
const one = async (text: string, values: unknown[] = []) => (await q(text, values)).rows[0];
const individual = (id: string): Actor => ({ userId: id, accountId: id, role: "individual" });
const member = (user: string, company: string): Actor => ({
  userId: user,
  accountId: company,
  role: "merchant",
});
const closeAs = async (actor: Actor, via: Db = app): Promise<string> =>
  (
    (await via.withActor(actor, (tx) => tx.execute(sql`select core.close_account() as r`)))
      .rows[0] as { r: string }
  ).r;

let phoneSeq = 0;
/** A customer with every identity column filled, as the sign-up and the Google link make it. */
async function person(extra: { role?: string; kind?: string } = {}): Promise<string> {
  phoneSeq += 1;
  const id = randomUUID();
  await q(
    `insert into core.accounts (id, kind, role, full_name, phone_e164, phone_verified_at, email, google_sub, password_hash)
     values ($1, $2, $3, 'Personne Test', $4, now(), $5, $6, $7)`,
    [
      id,
      extra.kind ?? "customer",
      extra.role ?? "individual",
      `+2162030${String(1000 + phoneSeq)}`,
      `p${phoneSeq}@example.test`,
      `google-${id}`,
      `hash-${id}`,
    ],
  );
  return id;
}
let seq = 0;
async function address(
  owner: { account?: string; company?: string },
  extra: { archived?: boolean } = {},
): Promise<string> {
  return (
    await one(
      `insert into core.addresses (owner_account_id, owner_company_id, label, line, landmark, archived_at)
       values ($1, $2, 'Maison', 'Rue du Test 1', 'près du café', ${extra.archived ? "now()" : "null"}) returning id`,
      [owner.account ?? null, owner.company ?? null],
    )
  ).id as string;
}
async function recipient(
  owner: { account?: string; company?: string },
  addressId: string,
  extra: { archived?: boolean } = {},
): Promise<string> {
  return (
    await one(
      `insert into core.recipients (owner_account_id, owner_company_id, name, phone_e164, address_id, archived_at)
       values ($1, $2, 'Destinataire Test', '+21620000077', $3, ${extra.archived ? "now()" : "null"}) returning id`,
      [owner.account ?? null, owner.company ?? null, addressId],
    )
  ).id as string;
}
/** An order of the person (or of the company, made by a member), as 4b-2a leaves it: its own archived rows. */
async function order(
  who: { account: string; creator?: string } | { company: string; creator: string },
  status = "received",
  extra: Record<string, unknown> = {},
): Promise<{ id: string; recipient: string; address: string }> {
  seq += 1;
  const owner = "company" in who ? { company: who.company } : { account: who.account };
  const pickup = await address(owner, { archived: true });
  const recipientAddress = await address(owner, { archived: true });
  const rec = await recipient(owner, recipientAddress, { archived: true });
  const id = randomUUID();
  const row: Record<string, unknown> = {
    id,
    tracking_number: `FG-X${String(seq).padStart(3, "0")}-0000`,
    owner_account_id: "account" in who ? who.account : null,
    owner_company_id: "company" in who ? who.company : null,
    created_by:
      "creator" in who && who.creator ? who.creator : (who as { account: string }).account,
    service: "standard",
    payment_mode: "cashPickup",
    freight_payer: "sender",
    total_millimes: 5000,
    pickup_address_id: pickup,
    recipient_id: rec,
    status,
    delivery_instructions: "Sonner deux fois, code 4521",
    ...extra,
  };
  const cols = Object.keys(row);
  await q(
    `insert into core.orders (${cols.join(", ")}) values (${cols.map((_, i) => `$${i + 1}`).join(", ")})`,
    cols.map((c) => row[c]),
  );
  return { id, recipient: rec, address: pickup };
}

beforeAll(async () => {
  db = await startTestDb();
  ids = await seedMerchants(db);
  app = open("fastgo_app");
}, 240_000);
afterAll(async () => {
  await Promise.all(opened.map((d) => d.close()));
  await db?.stop();
});

describe("GH-23 B2: the definer takes no parameter, is owned by the eraser and is callable by the app only", () => {
  it("has the pinned search_path, no argument, the eraser as owner, EXECUTE for fastgo_app and nobody else", async () => {
    const f = await one(
      `select p.pronargs, pg_get_userbyid(p.proowner) as owner, p.prosecdef, p.proconfig,
              has_function_privilege('fastgo_app', p.oid, 'execute') as app,
              has_function_privilege('fastgo_worker', p.oid, 'execute') as worker,
              has_function_privilege('fastgo_readonly', p.oid, 'execute') as readonly,
              has_function_privilege('public', p.oid, 'execute') as public
         from pg_proc p where p.oid = 'core.close_account()'::regprocedure`,
    );
    expect(f).toMatchObject({
      pronargs: 0,
      owner: "fastgo_account_eraser",
      prosecdef: true,
      app: true,
      worker: false,
      readonly: false,
      public: false,
    });
    expect(f.proconfig).toEqual(["search_path=pg_catalog, core, pg_temp"]);
  });

  it("refuses a staff row, the worker and readonly logins, and a call with no identity; nothing is written", async () => {
    const agent = await person({ kind: "staff", role: "agent" });
    const before = await one("select * from core.accounts where id = $1", [agent]);
    await expectDbError(
      closeAs({ userId: agent, accountId: agent, role: "agent" }),
      /not a customer account/,
    );
    expect(await one("select * from core.accounts where id = $1", [agent])).toEqual(before);
    // The actor's claim says "individual", the stored role says agent: the stored role decides (RV-19).
    await expectDbError(closeAs(individual(agent)), /not a customer account/);
    expect(await one("select * from core.accounts where id = $1", [agent])).toEqual(before);
    const victim = await person();
    const victimBefore = await one("select * from core.accounts where id = $1", [victim]);
    await expectDbError(closeAs(individual(victim), open("fastgo_worker")), /permission denied/);
    await expectDbError(closeAs(individual(victim), open("fastgo_readonly")), /permission denied/);
    await expectDbError(
      app.withNoActor((tx) => tx.execute(sql`select core.close_account()`)),
      /forbidden/,
    );
    expect(await one("select * from core.accounts where id = $1", [victim])).toEqual(victimBefore);
  });

  it("closes the caller and nobody else: the same call under A's session leaves B untouched (RV-24)", async () => {
    const a = await person();
    const b = await person();
    const bBefore = await one("select * from core.accounts where id = $1", [b]);
    await address({ account: b });
    expect(await closeAs(individual(a))).toBe("closed");
    expect(await one("select * from core.accounts where id = $1", [b])).toEqual(bBefore);
    expect(
      (
        await one(
          "select count(*)::int as n from core.addresses where owner_account_id = $1 and erased_at is null",
          [b],
        )
      ).n,
    ).toBe(1);
  });
});

describe("GH-23 B2: the eraser's policies reach only rows of core.app_user_id() (a wrong WHERE cannot reach another person)", () => {
  /** Runs `statement` as the eraser, as the definer does, with the identity of A, and says how many rows it touched. */
  async function asEraser(user: string, statement: string): Promise<number> {
    const c = new pg.Client({ connectionString: db.url("postgres") });
    await c.connect();
    try {
      await c.query("begin");
      await c.query("select set_config('app.user_id', $1, true)", [user]);
      await c.query("set local role fastgo_account_eraser");
      const r = await c.query(statement);
      await c.query("rollback");
      return r.rowCount ?? 0;
    } finally {
      await c.end();
    }
  }
  let a: string;
  let b: string;
  const mine = async (table: string, col: string) =>
    (await one(`select count(*)::int as n from core.${table} where ${col} = $1`, [a])).n as number;
  beforeAll(async () => {
    a = await person();
    b = await person();
    for (const who of [a, b]) {
      const ad = await address({ account: who });
      await recipient({ account: who }, ad);
      await order({ account: who });
    }
    const phoneA = (await one("select phone_e164 from core.accounts where id = $1", [a]))
      .phone_e164 as string;
    const phoneB = (await one("select phone_e164 from core.accounts where id = $1", [b]))
      .phone_e164 as string;
    await q(
      `insert into core.outbox (topic, payload) values ('sms.code', jsonb_build_object('phone', $1::text)), ('sms.code', jsonb_build_object('phone', $2::text))`,
      [phoneA, phoneB],
    );
    await q(
      `insert into core.idempotency_keys (scope, account_id, fingerprint, token, locked_until, expires_at, status) values
               ($1, $2, 'f', gen_random_uuid(), now(), now() + interval '1 day', 'running'),
               ($3, $4, 'f', gen_random_uuid(), now(), now() + interval '1 day', 'running')`,
      [`${a}|POST /x|k`, a, `${b}|POST /x|k`, b],
    );
  });
  // Each statement has no WHERE of its own: the policy alone limits it to A. CONTROL: under B it reaches B's rows (not an empty table).
  it("accounts: an UPDATE with no WHERE touches one row, the caller's", async () => {
    expect(await asEraser(a, "update core.accounts set updated_at = now()")).toBe(1);
    expect(await asEraser(b, "update core.accounts set updated_at = now()")).toBe(1);
  });
  it("addresses: an UPDATE with no WHERE touches only the caller's rows", async () => {
    expect(await asEraser(a, "update core.addresses set landmark = ''")).toBe(
      await mine("addresses", "owner_account_id"),
    );
    expect(await mine("addresses", "owner_account_id")).toBeGreaterThan(0);
  });
  it("recipients: an UPDATE with no WHERE touches only the caller's rows", async () => {
    expect(await asEraser(a, "update core.recipients set archived_at = now()")).toBe(
      await mine("recipients", "owner_account_id"),
    );
    expect(await mine("recipients", "owner_account_id")).toBeGreaterThan(0);
  });
  it("orders: an UPDATE with no WHERE touches only the caller's own orders", async () => {
    expect(await asEraser(a, "update core.orders set delivery_instructions = ''")).toBe(
      await mine("orders", "owner_account_id"),
    );
    expect(await mine("orders", "owner_account_id")).toBeGreaterThan(0);
  });
  it("outbox: a DELETE with no WHERE removes only the pending sms.code row of the caller's phone", async () => {
    expect(await asEraser(a, "delete from core.outbox")).toBe(1);
    expect(await asEraser(b, "delete from core.outbox")).toBe(1);
  });
  it("idempotency_keys: a DELETE with no WHERE removes only the caller's keys", async () => {
    expect(await asEraser(a, "delete from core.idempotency_keys")).toBe(1);
    expect(await asEraser(b, "delete from core.idempotency_keys")).toBe(1);
  });
});

describe("GH-23 Q1 M1: only active orders block (and nothing else does)", () => {
  it("for every status of the CHECK of 0004: a status that is not final blocks, a final one does not; the SQL list is the domain list", async () => {
    const check = (
      await one(
        "select pg_get_constraintdef(c.oid) as def from pg_constraint c where c.conrelid = 'core.orders'::regclass and pg_get_constraintdef(c.oid) like '%''received''%' and c.contype = 'c' and pg_get_constraintdef(c.oid) like 'CHECK ((status%'",
      )
    ).def as string;
    const statuses = [...check.matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1]!);
    expect(statuses.length).toBeGreaterThanOrEqual(11);
    expect([...FINAL_ORDER_STATES].sort()).toEqual(
      expect.arrayContaining(["delivered", "canceled"]),
    );
    for (const status of statuses) {
      const who = await person();
      await order({ account: who }, status);
      const final = (FINAL_ORDER_STATES as readonly string[]).includes(status);
      expect([status, await closeAs(individual(who))]).toEqual([
        status,
        final ? "closed" : "activeOrder",
      ]);
      // The refusal wrote nothing: the identity is still there.
      expect([
        status,
        (
          await one(
            "select (full_name is not null) as kept, status from core.accounts where id = $1",
            [who],
          )
        ).kept,
      ]).toEqual([status, !final]);
    }
  });

  it("a canceled order whose fee is still for back office to decide does not block (Q1)", async () => {
    const who = await person();
    await order({ account: who }, "canceled", {
      canceled_at: new Date(),
      cancel_fee: "backOfficeDecides",
    });
    expect(await closeAs(individual(who))).toBe("closed");
  });

  it("a second call answers alreadyClosed and changes nothing", async () => {
    const who = await person();
    expect(await closeAs(individual(who))).toBe("closed");
    const row = await one("select * from core.accounts where id = $1", [who]);
    expect(await closeAs(individual(who))).toBe("alreadyClosed");
    expect(await one("select * from core.accounts where id = $1", [who])).toEqual(row);
  });
});

describe("GH-23 Q2: a merchant member closes only themself", () => {
  it("only the active orders THAT member created block; the company, its rows and the other member stay", async () => {
    const second = await person({ kind: "merchant", role: "merchant" });
    await q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin'), ($1, $3, 'user')",
      [ids.companyA, ids.userA, second],
    );
    // QA7: the other member counts only with a sign-in; the seed gives userA none.
    await q("update core.accounts set password_hash = 'x' where id = $1", [ids.userA]);
    const mineActive = await order({ company: ids.companyA, creator: second }, "assigned");
    const theirs = await order({ company: ids.companyA, creator: ids.userA }, "received");
    // The second member created an active order: refused. The first member created one too (theirs): refused, until it is final.
    expect(await closeAs(member(second, ids.companyA))).toBe("activeOrder");
    await q("update core.orders set status = 'delivered' where id = $1", [mineActive.id]);
    // CONTROL of the column: the company's other active order (created by userA) does not block `second`.
    // B1 (Helmi's ruling): a member's close leaves the company's records alone. Snapshot the company's saved rows and orders first.
    const companyRows = async () => ({
      addresses: (
        await q("select * from core.addresses where owner_company_id = $1 order by id", [
          ids.companyA,
        ])
      ).rows,
      recipients: (
        await q("select * from core.recipients where owner_company_id = $1 order by id", [
          ids.companyA,
        ])
      ).rows,
      orders: (
        await q(
          "select id, delivery_instructions, status, created_by from core.orders where owner_company_id = $1 order by id",
          [ids.companyA],
        )
      ).rows,
    });
    const savedAddress = await address({ company: ids.companyA }); // a company saved address (not archived, no order uses it)
    const before = await companyRows();
    expect(await closeAs(member(second, ids.companyA))).toBe("closed");
    expect(await companyRows()).toEqual(before); // the order `second` created keeps its delivery instructions, the saved address is unchanged
    expect(
      (
        await one("select delivery_instructions as d from core.orders where id = $1", [
          mineActive.id,
        ])
      ).d,
    ).toBe("Sonner deux fois, code 4521");
    expect(
      await one("select erased_at, line from core.addresses where id = $1", [savedAddress]),
    ).toMatchObject({ erased_at: null, line: expect.any(String) });
    expect(await closeAs(member(ids.userA, ids.companyA))).toBe("activeOrder");
    // The company, the other member's account, and every row of the company stay.
    expect((await one("select status from core.accounts where id = $1", [ids.userA])).status).toBe(
      "active",
    );
    expect(
      (
        await one(
          "select count(*)::int as n from core.addresses where owner_company_id = $1 and erased_at is null and line is not null",
          [ids.companyA],
        )
      ).n,
    ).toBeGreaterThan(0);
    expect(
      (
        await one(
          "select count(*)::int as n from core.recipients where owner_company_id = $1 and erased_at is null",
          [ids.companyA],
        )
      ).n,
    ).toBeGreaterThan(0);
    expect(
      (await one("select delivery_instructions as d from core.orders where id = $1", [theirs.id]))
        .d,
    ).toBe("Sonner deux fois, code 4521");
    expect(
      (await one("select count(*)::int as n from core.companies where id = $1", [ids.companyA])).n,
    ).toBe(1);
  });
});

describe("GH-23 Q1 Q3 S1 S2: what is erased and what stays", () => {
  // One closed person for the three tests below: the identity and the sessions, the saved rows, the delivery instructions.
  let who: string;
  let savedAddress: string;
  let savedRecipient: string;
  let deletedAddress: string;
  let delivered: Awaited<ReturnType<typeof order>>;
  beforeAll(async () => {
    who = await person();
    savedAddress = await address({ account: who });
    savedRecipient = await recipient({ account: who }, await address({ account: who }));
    deletedAddress = await address({ account: who }, { archived: true });
    delivered = await order({ account: who }, "delivered");
    expect(await closeAs(individual(who))).toBe("closed");
  });

  it("erases the identity of the account and invalidates its sessions", async () => {
    expect(
      await one(
        "select full_name, phone_e164, email, google_sub, password_hash, phone_verified_at, status, closed_at is not null as closed_at, sessions_valid_from > now() - interval '1 minute' as invalidated from core.accounts where id = $1",
        [who],
      ),
    ).toEqual({
      full_name: null,
      phone_e164: null,
      email: null,
      google_sub: null,
      password_hash: null,
      phone_verified_at: null,
      status: "closed",
      closed_at: true,
      invalidated: true,
    });
  });

  it("erases the saved rows that no order uses (archived or not) and keeps the rows an order uses (Q1)", async () => {
    for (const id of [savedAddress, deletedAddress]) {
      expect(
        await one(
          "select label, line, landmark, location, erased_at is not null as erased, archived_at is not null as archived from core.addresses where id = $1",
          [id],
        ),
      ).toEqual({
        label: null,
        line: null,
        landmark: "",
        location: null,
        erased: true,
        archived: true,
      });
    }
    expect(
      await one(
        "select name, phone_e164, erased_at is not null as erased, archived_at is not null as archived from core.recipients where id = $1",
        [savedRecipient],
      ),
    ).toEqual({
      name: null,
      phone_e164: null,
      erased: true,
      archived: true,
    });
    // The delivered order keeps its recipient and its two addresses.
    expect(
      await one("select name, phone_e164, erased_at from core.recipients where id = $1", [
        delivered.recipient,
      ]),
    ).toEqual({ name: "Destinataire Test", phone_e164: "+21620000077", erased_at: null });
    expect(
      (await one("select line, erased_at from core.addresses where id = $1", [delivered.address]))
        .line,
    ).toBe("Rue du Test 1");
    const used = await one(
      "select a.line, a.erased_at from core.orders o join core.recipients r on r.id = o.recipient_id join core.addresses a on a.id = r.address_id where o.id = $1",
      [delivered.id],
    );
    expect(used).toEqual({ line: "Rue du Test 1", erased_at: null });
  });

  it("blanks the delivery instructions of the person's orders and nothing else on them (Q3)", async () => {
    expect(
      await one(
        "select delivery_instructions as d, tracking_number, total_millimes::int as total, status from core.orders where id = $1",
        [delivered.id],
      ),
    ).toEqual({
      d: "",
      tracking_number: expect.stringMatching(/^FG-X/),
      total: 5000,
      status: "delivered",
    });
  });

  it("a saved copy of a recipient and its address are erased even when an order keeps its own copy; B's rows are untouched (RV-24)", async () => {
    const a = await person();
    const b = await person();
    const bRows = async () =>
      (
        await q(
          "select r.name, r.phone_e164, ad.line from core.recipients r join core.addresses ad on ad.id = r.address_id where r.owner_account_id = $1",
          [b],
        )
      ).rows;
    await recipient({ account: b }, await address({ account: b }));
    const savedA = await recipient({ account: a }, await address({ account: a }));
    await order({ account: a }, "delivered");
    const before = await bRows();
    expect(before.length).toBe(1);
    await closeAs(individual(a));
    expect((await one("select name from core.recipients where id = $1", [savedA])).name).toBeNull();
    expect(await bRows()).toEqual(before);
  });

  it("the outbox: pending sms.code rows of the old phone go, the others stay; the idempotency keys of the account go", async () => {
    const a = await person();
    const b = await person();
    const phone = async (id: string) =>
      (await one("select phone_e164 from core.accounts where id = $1", [id])).phone_e164 as string;
    const [pa, pb] = [await phone(a), await phone(b)];
    const outbox = async (label: string, topic: string, p: string, processed = false) =>
      (
        await one(
          `insert into core.outbox (topic, payload, processed_at) values ($1, jsonb_build_object('phone', $2::text, 'label', $3::text), ${processed ? "now()" : "null"}) returning id`,
          [topic, p, label],
        )
      ).id as string;
    const mine = await outbox("mine", "sms.code", pa);
    const sent = await outbox("sent", "sms.code", pa, true);
    const tracking = await outbox("tracking", "sms.tracking", pa);
    const theirs = await outbox("theirs", "sms.code", pb);
    for (const [owner, key] of [
      [a, "ka"],
      [b, "kb"],
    ] as const) {
      await q(
        `insert into core.idempotency_keys (scope, account_id, fingerprint, token, locked_until, expires_at, status) values ($1, $2, 'f', gen_random_uuid(), now(), now() + interval '1 day', 'running')`,
        [`${owner}|POST /v1/orders|${key}`, owner],
      );
    }
    await closeAs(individual(a));
    const left = (
      await q("select id from core.outbox where id = any($1)", [[mine, sent, tracking, theirs]])
    ).rows
      .map((r) => r.id as string)
      .sort();
    expect(left).toEqual([sent, tracking, theirs].sort());
    expect(
      (await one("select count(*)::int as n from core.idempotency_keys where account_id = $1", [a]))
        .n,
    ).toBe(0);
    expect(
      (await one("select count(*)::int as n from core.idempotency_keys where account_id = $1", [b]))
        .n,
    ).toBe(1);
  });

  it("an SMS the worker is sending (row locked) is left alone, and the close does not wait for it (S3: one SMS in flight)", async () => {
    const a = await person();
    const phoneA = (await one("select phone_e164 from core.accounts where id = $1", [a]))
      .phone_e164 as string;
    const inFlight = (
      await one(
        "insert into core.outbox (topic, payload) values ('sms.code', jsonb_build_object('phone', $1::text)) returning id",
        [phoneA],
      )
    ).id as string;
    const worker = new pg.Client({ connectionString: db.url("postgres") });
    await worker.connect();
    try {
      await worker.query("begin");
      await worker.query("select id from core.outbox where id = $1 for update", [inFlight]);
      const started = Date.now();
      expect(await closeAs(individual(a))).toBe("closed");
      expect(Date.now() - started).toBeLessThan(5_000);
      await worker.query("commit");
    } finally {
      await worker.end();
    }
    expect(
      (await one("select count(*)::int as n from core.outbox where id = $1", [inFlight])).n,
    ).toBe(1);
  });
});

describe("GH-23 S1 RV-23: every NULL is paired with erased_at by a CHECK (one test per CHECK)", () => {
  const erase = (table: string, id: string, set: string) =>
    q(`update core.${table} set ${set} where id = $1`, [id]);
  it("addresses: a null line without erased_at, and an erased_at with a line, are refused", async () => {
    const id = await address({ account: await person() }, { archived: true });
    await expectDbError(erase("addresses", id, "line = null"), /addresses_erased_line/);
    await expectDbError(erase("addresses", id, "erased_at = now()"), /addresses_erased_line/);
    await erase("addresses", id, "line = null, erased_at = now()"); // CONTROL: the pair is accepted
  });
  it("addresses: an erased row must be archived", async () => {
    const id = await address({ account: await person() });
    await expectDbError(
      erase("addresses", id, "line = null, erased_at = now()"),
      /addresses_erased_archived/,
    );
  });
  it("recipients: a null name, and a null phone, each without erased_at, are refused; so is an erased_at with either", async () => {
    const who = await person();
    const id = await recipient({ account: who }, await address({ account: who }), {
      archived: true,
    });
    await expectDbError(erase("recipients", id, "name = null"), /recipients_erased_name/);
    await expectDbError(erase("recipients", id, "phone_e164 = null"), /recipients_erased_phone/);
    await expectDbError(
      erase("recipients", id, "erased_at = now()"),
      /recipients_erased_(name|phone)/,
    );
    await erase("recipients", id, "name = null, phone_e164 = null, erased_at = now()");
  });
  it("recipients: an erased row must be archived", async () => {
    const who = await person();
    const id = await recipient({ account: who }, await address({ account: who }));
    await expectDbError(
      erase("recipients", id, "name = null, phone_e164 = null, erased_at = now()"),
      /recipients_erased_archived/,
    );
  });
  it("accounts: a closed account holds no identity column", async () => {
    const columns = [
      "full_name",
      "phone_e164",
      "email",
      "google_sub",
      "password_hash",
      "phone_verified_at",
    ];
    const filled: Record<string, string> = {
      full_name: "'X'",
      phone_e164: "'+21620999999'",
      email: "'x@example.test'",
      google_sub: "'g'",
      password_hash: "'h'",
      phone_verified_at: "now()",
    };
    for (const keep of columns) {
      const id = await person();
      const set = columns.map((c) => `${c} = ${c === keep ? filled[c] : "null"}`).join(", ");
      await expectDbError(
        q(`update core.accounts set ${set}, status = 'closed', closed_at = now() where id = $1`, [
          id,
        ]),
        /accounts_closed_erased/,
      );
    }
    // CONTROL: with every column null the same update is accepted.
    const ok = await person();
    await q(
      `update core.accounts set ${columns.map((c) => `${c} = null`).join(", ")}, status = 'closed', closed_at = now() where id = $1`,
      [ok],
    );
  });
  it("the app has no right on erased_at, and cannot bring an erased row back (RV-20)", async () => {
    const who = await person();
    const row = await address({ account: who }, { archived: true });
    await expectDbError(
      app.withActor(individual(who), (tx) =>
        tx.execute(sql`update core.addresses set erased_at = now() where id = ${row}::uuid`),
      ),
      /permission denied/,
    );
    await expectDbError(
      app.withActor(individual(who), (tx) =>
        tx.execute(
          sql`update core.recipients set erased_at = null where owner_account_id = ${who}::uuid`,
        ),
      ),
      /permission denied/,
    );
    // Nor can it write an erased row at INSERT (0016 grants INSERT column by column, without erased_at).
    await expectDbError(
      app.withActor(individual(who), (tx) =>
        tx.execute(
          sql`insert into core.addresses (owner_account_id, line, archived_at, erased_at) values (${who}::uuid, null, now(), now())`,
        ),
      ),
      /permission denied/,
    );
    await expectDbError(
      app.withActor(individual(who), (tx) =>
        tx.execute(
          sql`insert into core.recipients (owner_account_id, name, phone_e164, archived_at, erased_at) values (${who}::uuid, null, null, now(), now())`,
        ),
      ),
      /permission denied/,
    );
  });
});

describe("GH-23 B1: the account row is always locked first (two connections, both orders of arrival)", () => {
  /** A raw connection as the app login, inside a transaction with the identity of `actor`. */
  async function inTx(actor: Actor): Promise<pg.Client> {
    const c = new pg.Client({ connectionString: db.url("fastgo_app") });
    await c.connect();
    await c.query("begin");
    await c.query(
      "select set_config('app.user_id', $1, true), set_config('app.company_id', $2, true), set_config('app.role', $3, true)",
      [actor.userId, actor.accountId, actor.role],
    );
    return c;
  }
  const pending = async (p: Promise<unknown>, ms = 400): Promise<boolean> => {
    let done = false;
    void p.then(
      () => (done = true),
      () => (done = true),
    );
    await new Promise((r) => setTimeout(r, ms));
    return !done;
  };

  it("a writer in flight (account read FOR SHARE) makes the close wait; the close then sees what the writer committed and erases it", async () => {
    const who = await person();
    const writer = await inTx(individual(who));
    await writer.query("select status from core.accounts where id = $1 for share", [who]);
    const closing = closeAs(individual(who));
    expect(await pending(closing)).toBe(true);
    const row = (
      await writer.query(
        "insert into core.addresses (owner_account_id, line) values ($1, 'Rue en vol') returning id",
        [who],
      )
    ).rows[0].id as string;
    await writer.query("commit");
    expect(await closing).toBe("closed");
    await writer.end();
    expect(
      (
        await one(
          "select line, erased_at is not null as erased from core.addresses where id = $1",
          [row],
        )
      ).erased,
    ).toBe(true);
  });

  it("a close in flight (account FOR UPDATE) makes a writer wait, and the writer then reads closed (nothing is written)", async () => {
    const who = await person();
    const closer = await inTx(individual(who));
    expect((await closer.query("select core.close_account() as r")).rows[0].r).toBe("closed");
    const writer = await inTx(individual(who));
    const read = writer.query("select status from core.accounts where id = $1 for share", [who]);
    expect(await pending(read)).toBe(true);
    await closer.query("commit");
    expect((await read).rows[0].status).toBe("closed");
    await writer.query("rollback");
    await closer.end();
    await writer.end();
  });

  it("the definers behind cancel and behind the order history wait for the close, then refuse the closed account", async () => {
    for (const call of [
      "select core.lock_order($1, 'cancel')",
      "select core.record_order_created($1)",
    ]) {
      const who = await person();
      const o = await order({ account: who }, "delivered"); // an old order: the close is allowed
      const closer = await inTx(individual(who));
      await closer.query("select core.close_account()");
      const writer = await inTx(individual(who));
      const settled = writer.query(call, [o.id]).then(
        () => "ok",
        (e: Error) => e.message,
      );
      expect([call, await pending(settled)]).toEqual([call, true]);
      await closer.query("commit");
      expect(await settled, call).toMatch(/forbidden|not found/);
      await writer.query("rollback");
      await writer.end();
      await closer.end();
    }
  });
});

describe("#416 R105 PRO-01: the last active member of a company and the claims on its orders", () => {
  /** A company of its own, with `closer` as admin; `others` as it says (an ended membership, a closed account, an active one, an invited admin who never signed in). */
  async function company(others: ("removed" | "closed" | "active" | "invited")[] = []) {
    const id = (
      await one("insert into core.companies (legal_name) values ('Boutique Test') returning id")
    ).id as string;
    const join = async (role: string) => {
      const user = await person({ kind: "merchant", role: "merchant" });
      await q(
        "insert into core.company_members (company_id, account_id, role) values ($1, $2, $3)",
        [id, user, role],
      );
      return user;
    };
    const closer = await join("admin");
    const rest: string[] = [];
    for (const kind of others) {
      const user = await join(kind === "invited" ? "admin" : "user");
      if (kind === "invited")
        await q(
          "update core.accounts set password_hash = null, google_sub = null, phone_verified_at = null where id = $1",
          [user],
        );
      if (kind === "removed")
        await q("update core.company_members set removed_at = now() where account_id = $1", [user]);
      if (kind === "closed")
        await q(
          `update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, email = null,
                  google_sub = null, password_hash = null, phone_verified_at = null where id = $1`,
          [user],
        );
      rest.push(user);
    }
    return { id, closer, others: rest };
  }
  /** A claim on a finished order of the company, opened by `by` (who created the order). */
  async function claim(companyId: string, by: string, status = "open", category = "delay") {
    const o = await order({ company: companyId, creator: by }, "delivered");
    await q(
      `insert into core.tickets (order_id, opened_by, category, status, closed_at, first_closed_at)
       values ($1, $2, $3, $4, case when $4 = 'resolved' then now() end, case when $4 = 'resolved' then now() end)`,
      [o.id, category === "contact" ? null : by, category, status],
    );
  }

  it("the last active member is refused for an unresolved claim that another, gone, member opened", async () => {
    for (const status of ["open", "to_complete"]) {
      const c = await company(["removed", "closed"]);
      await claim(c.id, c.others[0]!, status);
      expect(await closeAs(member(c.closer, c.id)), status).toBe("openClaim");
    }
  });

  it("a resolved claim and a contact request do not block", async () => {
    const c = await company(["removed"]);
    await claim(c.id, c.others[0]!, "resolved");
    await claim(c.id, c.others[0]!, "open", "contact");
    expect(await closeAs(member(c.closer, c.id))).toBe("closed");
  });

  it("with another active member left, the company's claim does not block", async () => {
    const c = await company(["active"]);
    await claim(c.id, c.others[0]!);
    // the closer is not the only admin: the one left takes the company
    await q("update core.company_members set role = 'admin' where account_id = $1", [c.others[0]]);
    expect(await closeAs(member(c.closer, c.id))).toBe("closed");
  });

  it("another company's claim does not block, also one the person left", async () => {
    const mine = await company();
    const theirs = await company(["removed"]);
    await claim(theirs.id, theirs.others[0]!);
    await q(
      "insert into core.company_members (company_id, account_id, role, removed_at) values ($1, $2, 'user', now())",
      [theirs.id, mine.closer],
    );
    expect(await closeAs(member(mine.closer, mine.id))).toBe("closed");
  });

  let invoiceSeq = 0;
  /** A monthly invoice of the company (FIN-02), billed to `customer`; `due` 0 is fully paid. */
  async function invoice(companyId: string, customer: string, due: number, dueOn = "2040-02-01") {
    invoiceSeq += 1;
    await q(
      `insert into gestion.invoices (number, customer_id, company_id, issued_at, net_millimes, total_millimes, due_millimes, status,
                                     buyer_name, period, due_on)
       values ($1, $2, $3, '2026-01-02T08:00:00Z', 5000, 5000, $4::bigint,
               case when $4::bigint = 0 then 'paid' when $4::bigint < 5000 then 'partial' else 'unpaid' end, 'Boutique Test', '2025-12', $5)`,
      [`FAC-2026-77${String(10000 + invoiceSeq)}`, customer, companyId, due, dueOn],
    );
  }

  it("QA7 R105 T37: the last active member is refused while an order of the company is not final, whoever created it", async () => {
    for (const status of ["received", "in_transit"]) {
      const c = await company(["removed"]);
      await order({ company: c.id, creator: c.others[0]! }, status);
      expect(await closeAs(member(c.closer, c.id)), status).toBe("activeOrder");
    }
  });

  it("QA7 R105 T37: the last active member is refused while an invoice of the company is not fully paid", async () => {
    for (const [name, due, dueOn] of [
      ["unpaid", 5000, "2026-01-10"],
      ["partially paid", 1200, "2026-01-10"],
      ["not yet due", 5000, "2040-02-01"],
    ] as const) {
      const c = await company(["removed"]);
      await invoice(c.id, c.others[0]!, due, dueOn);
      expect(await closeAs(member(c.closer, c.id)), name).toBe("amountDue");
      expect((await one("select status from core.accounts where id = $1", [c.closer])).status).toBe(
        "active",
      );
    }
  });

  it("QA7 R105: a paid invoice and a finished order of the company do not block", async () => {
    const c = await company(["removed"]);
    await order({ company: c.id, creator: c.others[0]! }, "delivered");
    await invoice(c.id, c.others[0]!, 0);
    expect(await closeAs(member(c.closer, c.id))).toBe("closed");
  });

  it("QA7 R105: with another active member left, the company's order and invoice do not block", async () => {
    const c = await company(["active", "removed"]);
    await q("update core.company_members set role = 'admin' where account_id = $1", [c.others[0]]);
    await order({ company: c.id, creator: c.others[1]! });
    await invoice(c.id, c.others[1]!, 5000);
    expect(await closeAs(member(c.closer, c.id))).toBe("closed");
  });

  it("QA7 R105: another company's order or invoice never blocks, also one the person left", async () => {
    const mine = await company();
    const theirs = await company(["removed"]);
    await q(
      "insert into core.company_members (company_id, account_id, role, removed_at) values ($1, $2, 'user', now())",
      [theirs.id, mine.closer],
    );
    await order({ company: theirs.id, creator: theirs.others[0]! });
    await invoice(theirs.id, mine.closer, 5000);
    expect(await closeAs(member(mine.closer, mine.id))).toBe("closed");
  });

  it("QA7 R105 T37: an invited member who never signed in is not another active member: order, invoice and claim still block", async () => {
    const running = await company(["invited"]);
    await order({ company: running.id, creator: running.others[0]! }, "received");
    const owing = await company(["invited"]);
    await invoice(owing.id, owing.others[0]!, 5000);
    const claimed = await company(["invited"]);
    await claim(claimed.id, claimed.others[0]!);
    for (const [c, outcome] of [
      [running, "activeOrder"],
      [owing, "amountDue"],
      [claimed, "openClaim"],
    ] as const)
      expect(await closeAs(member(c.closer, c.id)), outcome).toBe(outcome);
    const free = await company(["invited"]);
    expect(await closeAs(member(free.closer, free.id))).toBe("closed");
  });
});

import { randomUUID } from "node:crypto";
import { CLAIM_MESSAGE_MAX_CHARS } from "@fastgo/domain";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ClaimsRepo } from "../claims/claims.repo.ts";
import { Db } from "../db/index.ts";
import { startTestDb, type TestDb } from "./harness.ts";

/** R804: the reopening time of a claim opened with the first setting. */
const CLAIM_REOPEN_WINDOW_MS = 30 * 24 * 3_600_000;
// GH-24 (0031): the claims in the database. B1 (RV-21): the app writes neither table, the three definers do. B2 (RV-20): each reads the
// account FOR SHARE first. B3: an unresolved claim blocks the close. B4 / RV-23: the CHECKs as the last line. S4: who reads what. R804: the
// window, compared with packages/domain. The HTTP side is in claims.int.test.ts.

let db: TestDb;
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);
const rows = async (text: string, values: unknown[] = []) =>
  (await q(text, values)).rows as Record<string, any>[]; // eslint-disable-line @typescript-eslint/no-explicit-any
const count = async (table: string, where = "true", values: unknown[] = []) =>
  Number((await q(`select count(*) as n from ${table} where ${where}`, values)).rows[0].n);

beforeAll(async () => {
  db = await startTestDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

type Caller = { user: string; company?: string; role?: string };
/** A connection of the app login with the identity of one request (as Db.withActor), in its own transaction. */
async function connect(who: Caller): Promise<pg.Client> {
  const c = new pg.Client({ connectionString: db.url("fastgo_app") });
  await c.connect();
  await c.query("begin");
  await c.query(
    "select set_config('app.user_id', $1, true), set_config('app.company_id', $2, true), set_config('app.role', $3, true)",
    [who.user, who.company ?? "", who.role ?? (who.company ? "merchant" : "individual")],
  );
  return c;
}
/** One statement as the app login, committed; the pg error is thrown as is (its `code`). */
async function as(who: Caller, text: string, values: unknown[] = []) {
  const c = await connect(who);
  try {
    const r = await c.query(text, values);
    await c.query("commit");
    return r.rows as Record<string, any>[]; // eslint-disable-line @typescript-eslint/no-explicit-any
  } catch (e) {
    await c.query("rollback").catch(() => undefined);
    throw e;
  } finally {
    await c.end();
  }
}
const refused = async (work: Promise<unknown>) =>
  work.then(
    () => "ok",
    (e: { code?: string }) => e.code,
  );

let seq = 0;
async function account(role = "individual", status = "active"): Promise<string> {
  seq += 1;
  const id = randomUUID();
  const kind = role === "individual" ? "customer" : role === "merchant" ? "merchant" : "staff";
  await q(
    `insert into core.accounts (id, kind, role, full_name, phone_e164) values ($1, $2, $3, 'Client Test', $4)`,
    [id, kind, role, `+2162040${String(1000 + seq)}`],
  );
  if (status === "closed")
    await q(
      `update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null where id = $1`,
      [id],
    );
  return id;
}
async function company(...members: string[]): Promise<string> {
  const id = randomUUID();
  await q(`insert into core.companies (id, legal_name) values ($1, 'Boutique Test')`, [id]);
  for (const m of members)
    await q(
      `insert into core.company_members (company_id, account_id, role) values ($1, $2, 'user')`,
      [id, m],
    );
  return id;
}
const signsIn = (id: string) =>
  q("update core.accounts set password_hash = 'x' where id = $1", [id]);
/** An order (any state, S3) of one owner; returns its tracking number. */
async function order(
  owner: { account?: string; company?: string },
  creator: string,
  status = "received",
) {
  seq += 1;
  const tracking = `FG-C${String(seq).padStart(3, "0")}-0000`;
  const o = { account: owner.account ?? null, company: owner.company ?? null };
  const addr = async () =>
    (
      await q(
        `insert into core.addresses (owner_account_id, owner_company_id, line, archived_at) values ($1, $2, 'Rue Test', now()) returning id`,
        [o.account, o.company],
      )
    ).rows[0].id as string;
  const pickup = await addr();
  const rec = (
    await q(
      `insert into core.recipients (owner_account_id, owner_company_id, name, phone_e164, address_id, archived_at)
       values ($1, $2, 'Destinataire Test', '+21620000077', $3, now()) returning id`,
      [o.account, o.company, await addr()],
    )
  ).rows[0].id as string;
  await q(
    `insert into core.orders (tracking_number, owner_account_id, owner_company_id, created_by, service, payment_mode, freight_payer,
                              total_millimes, pickup_address_id, recipient_id, status)
     values ($1, $2, $3, $4, 'standard', 'cashPickup', 'sender', 5000, $5, $6, $7)`,
    [tracking, o.account, o.company, creator, pickup, rec, status],
  );
  return tracking;
}
const AT = new Date(Date.UTC(2026, 11, 1, 8, 0));
const create = (who: Caller, code: string, body = "Le colis est abîmé.", at: Date = AT) =>
  as(who, "select core.create_claim($1, 'damage', $2, $3) as ref", [
    code,
    body,
    at.toISOString(),
  ]).then((r) => r[0]!.ref as string);
const reply = (who: Caller, ref: string, at: Date, body = "Voici la photo.") =>
  as(who, "select o_outcome from core.reply_claim($1, $2, $3)", [ref, body, at.toISOString()]).then(
    (r) => r[0]!.o_outcome as string,
  );
const reopenFull = (who: Caller, ref: string, at: Date) =>
  as(who, "select o_outcome, o_previous_closed_at from core.reopen_claim($1, $2)", [
    ref,
    at.toISOString(),
  ]).then((r) => r[0]!);
const reopen = (who: Caller, ref: string, at: Date) =>
  reopenFull(who, ref, at).then((r) => r.o_outcome as string);
/** Staff's closing, as the back-office (#44) will do it: the superuser stands in for it. */
const resolve = (ref: string, at: Date) =>
  q("update core.tickets set status = 'resolved', closed_at = $2 where ref = $1", [
    ref,
    at.toISOString(),
  ]);
const ticket = async (ref: string) =>
  (
    await rows(
      "select id, status, closed_at, first_closed_at, updated_at, opened_by from core.tickets where ref = $1",
      [ref],
    )
  )[0]!;

describe("GH-24 B1 RV-21: the app login writes neither table; a read-back shows nothing changed", () => {
  it("INSERT (as resolved, with closed_at, plain), UPDATE (status, closed_at, archived_at, category) and DELETE on core.tickets: 42501", async () => {
    const me = await account();
    const code = await order({ account: me }, me);
    const ref = await create({ user: me }, code);
    const orderId = (
      await rows("select id from core.orders where tracking_number = $1", [code])
    )[0]!.id;
    const before = await rows("select * from core.tickets where ref = $1", [ref]);
    for (const sql of [
      `insert into core.tickets (order_id, opened_by, category, status, closed_at) values ('${orderId}', '${me}', 'damage', 'resolved', now())`,
      `insert into core.tickets (order_id, opened_by, category, closed_at) values ('${orderId}', '${me}', 'damage', now())`,
      `insert into core.tickets (order_id, opened_by, category) values ('${orderId}', '${me}', 'damage')`,
      `update core.tickets set status = 'resolved', closed_at = now() where ref = '${ref}'`,
      `update core.tickets set archived_at = now() where ref = '${ref}'`,
      `update core.tickets set category = 'other' where ref = '${ref}'`,
      `delete from core.tickets where ref = '${ref}'`,
    ])
      expect([sql.slice(0, 50), await refused(as({ user: me }, sql))]).toEqual([
        sql.slice(0, 50),
        "42501",
      ]);
    expect(await rows("select * from core.tickets where ref = $1", [ref])).toEqual(before);
  });

  it("INSERT on core.ticket_messages (is_internal = true, author_kind = staff, plain) and DELETE: 42501, nothing added", async () => {
    const me = await account();
    const ref = await create({ user: me }, await order({ account: me }, me));
    const t = (await ticket(ref)).id;
    const n = await count("core.ticket_messages", "ticket_id = $1", [t]);
    for (const sql of [
      `insert into core.ticket_messages (ticket_id, author_id, body, is_internal) values ('${t}', '${me}', 'note', true)`,
      `insert into core.ticket_messages (ticket_id, author_id, body, author_kind) values ('${t}', '${me}', 'x', 'staff')`,
      `insert into core.ticket_messages (ticket_id, author_id, body) values ('${t}', '${me}', 'x')`,
      `delete from core.ticket_messages where ticket_id = '${t}'`,
    ])
      expect([sql.slice(0, 60), await refused(as({ user: me }, sql))]).toEqual([
        sql.slice(0, 60),
        "42501",
      ]);
    expect(await count("core.ticket_messages", "ticket_id = $1", [t])).toBe(n);
  });

  it("the definers: owned by fastgo_claim_writer, SECURITY DEFINER, pinned search_path; the app may run only the three writers", async () => {
    const fns = await rows(
      `select p.oid::regprocedure::text as f, pg_get_userbyid(p.proowner) as owner, p.prosecdef, p.proconfig,
              has_function_privilege('fastgo_app', p.oid, 'execute') as app,
              has_function_privilege('fastgo_worker', p.oid, 'execute') as worker,
              has_function_privilege('fastgo_readonly', p.oid, 'execute') as ro,
              coalesce((select bool_or(a.grantee = 0) from aclexplode(p.proacl) a), false) as public
         from pg_proc p where p.pronamespace = 'core'::regnamespace
          and p.proname in ('claim_actor', 'claim_for_update', 'create_claim', 'reply_claim', 'reopen_claim') order by 1`,
    );
    const pinned = {
      owner: "fastgo_claim_writer",
      prosecdef: true,
      proconfig: ["search_path=pg_catalog, core, pg_temp"],
    };
    const none = { worker: false, ro: false, public: false };
    expect(fns).toEqual([
      { f: "core.claim_actor()", ...pinned, app: false, ...none },
      { f: "core.claim_for_update(text,text)", ...pinned, app: false, ...none },
      {
        f: "core.create_claim(text,text,text,timestamp with time zone,uuid[],date,time without time zone)",
        ...pinned,
        app: true,
        ...none,
      },
      { f: "core.reopen_claim(text,timestamp with time zone)", ...pinned, app: true, ...none },
      {
        f: "core.reply_claim(text,text,timestamp with time zone,uuid[])",
        ...pinned,
        app: true,
        ...none,
      },
    ]);
  });
});

describe("GH-24 RV-23 B4: the CHECKs, each with its NULL or edge case", () => {
  it("resolved if and only if closed_at is set (both NULL cases), the three statuses only, archived_at never set, the reference format", async () => {
    const me = await account();
    const ref = await create({ user: me }, await order({ account: me }, me));
    for (const [sql, constraint] of [
      [
        `update core.tickets set status = 'resolved', closed_at = null where ref = '${ref}'`,
        "tickets_closed_pair",
      ],
      [`update core.tickets set closed_at = now() where ref = '${ref}'`, "tickets_closed_pair"],
      [`update core.tickets set status = 'closed' where ref = '${ref}'`, "tickets_status"],
      [
        `update core.tickets set archived_at = now() where ref = '${ref}'`,
        "tickets_archived_unset",
      ],
      [`update core.tickets set ref = 'T-12' where ref = '${ref}'`, "tickets_ref_format"],
      [
        `update core.tickets set closed_at = created_at - interval '1 second', status = 'resolved' where ref = '${ref}'`,
        "tickets_closed_after",
      ],
    ] as const)
      await expect(q(sql), constraint).rejects.toMatchObject({ code: "23514", constraint });
    // CONTROL: the pair is accepted both ways
    await resolve(ref, new Date());
    await q(`update core.tickets set status = 'to_complete', closed_at = null where ref = $1`, [
      ref,
    ]);
  });

  it("S3 RV-23: first_closed_at is set by the first close, kept by a reopen, never moved or cleared; each CHECK says what NULL does", async () => {
    const me = await account();
    const ref = await create({ user: me }, await order({ account: me }, me));
    expect((await ticket(ref)).first_closed_at).toBeNull();
    const day = 24 * 3_600_000;
    const first = new Date(AT.getTime() + 60_000);
    await resolve(ref, first);
    expect(await ticket(ref)).toMatchObject({ closed_at: first, first_closed_at: first });
    // a reopen clears closed_at only (the NULL side of the CHECKs passes); the second close leaves the first time where it was
    await q("update core.tickets set status = 'open', closed_at = null where ref = $1", [ref]);
    expect(await ticket(ref)).toMatchObject({ closed_at: null, first_closed_at: first });
    const second = new Date(first.getTime() + 20 * day);
    await resolve(ref, second);
    expect(await ticket(ref)).toMatchObject({ closed_at: second, first_closed_at: first });
    // never cleared, never moved (the trigger), also while closed and also in the same statement as a reopen
    for (const set of [
      "first_closed_at = null",
      "first_closed_at = first_closed_at + interval '1 second'",
      "status = 'open', closed_at = null, first_closed_at = null",
    ])
      await expect(
        q(`update core.tickets set ${set} where ref = $1`, [ref]),
        set,
      ).rejects.toMatchObject({
        code: "23514",
      });
    // the first close is never after the latest one: the CHECK, with a latest close that moves back
    await expect(
      q("update core.tickets set closed_at = $2 where ref = $1", [
        ref,
        new Date(first.getTime() - 1000).toISOString(),
      ]),
    ).rejects.toMatchObject({ code: "23514", constraint: "tickets_first_closed_order" });
    // a closed claim with no first closing time (the trigger bypassed, as a replica session does): refused by its own CHECK
    const c = new pg.Client({ connectionString: db.url("postgres") });
    await c.connect();
    try {
      await c.query("begin");
      await c.query("set local session_replication_role = replica");
      await expect(
        c.query("update core.tickets set first_closed_at = null where ref = $1", [ref]),
      ).rejects.toMatchObject({ code: "23514", constraint: "tickets_first_closed_set" });
    } finally {
      await c.query("rollback").catch(() => undefined);
      await c.end();
    }
    expect(await ticket(ref)).toMatchObject({ closed_at: second, first_closed_at: first });
  });

  it("the message cap is the domain's CLAIM_MESSAGE_MAX_CHARS, in code points; author_kind is client or staff", async () => {
    const me = await account();
    const t = (await ticket(await create({ user: me }, await order({ account: me }, me)))).id;
    const ins = (body: string, kind = "client") =>
      q(
        `insert into core.ticket_messages (ticket_id, author_id, body, author_kind) values ($1, $2, $3, $4)`,
        [t, me, body, kind],
      );
    await ins("😀".repeat(CLAIM_MESSAGE_MAX_CHARS));
    await expect(ins("😀".repeat(CLAIM_MESSAGE_MAX_CHARS + 1))).rejects.toMatchObject({
      code: "23514",
      constraint: "ticket_messages_body_max",
    });
    await expect(ins("x", "bot")).rejects.toMatchObject({
      code: "23514",
      constraint: "ticket_messages_author_kind",
    });
  });

  it("S2: author_kind has no default (an insert without it fails 23502), the client writer may insert it, the app may not", async () => {
    const me = await account();
    const t = (await ticket(await create({ user: me }, await order({ account: me }, me)))).id;
    await expect(
      q(`insert into core.ticket_messages (ticket_id, author_id, body) values ($1, $2, 'x')`, [
        t,
        me,
      ]),
    ).rejects.toMatchObject({ code: "23502" });
    expect(
      await rows(
        `select column_default, is_nullable from information_schema.columns
          where table_schema = 'core' and table_name = 'ticket_messages' and column_name = 'author_kind'`,
      ),
    ).toEqual([{ column_default: null, is_nullable: "NO" }]);
    expect(
      await rows(
        `select has_column_privilege('fastgo_claim_writer', 'core.ticket_messages', 'author_kind', 'INSERT') as writer,
                has_column_privilege('fastgo_app', 'core.ticket_messages', 'author_kind', 'INSERT') as app`,
      ),
    ).toEqual([{ writer: true, app: false }]);
  });

  it("the reference: T- and 4 digits, then every digit kept past 9 999 (lpad would cut 10000 to 1000)", async () => {
    const me = await account();
    const code = await order({ account: me }, me);
    expect(await create({ user: me }, code)).toMatch(/^T-[0-9]{4}$/);
    await q("select setval('core.ticket_ref_seq', 9998)");
    expect(await create({ user: me }, code)).toBe("T-9999");
    expect(await create({ user: me }, code)).toBe("T-10000");
    expect(
      await rows(
        "select core.ticket_ref(1) as a, core.ticket_ref(999) as b, core.ticket_ref(123456) as c",
      ),
    ).toEqual([{ a: "T-0001", b: "T-0999", c: "T-123456" }]);
  });
});

describe("GH-24 create_claim: own orders only, any state, several per order (S3)", () => {
  it("an individual's canceled order: the claim and its first message, at p_at, by the caller, client, not internal", async () => {
    const me = await account();
    const code = await order({ account: me }, me, "canceled");
    const ref = await create({ user: me }, code);
    const second = await create({ user: me }, code);
    expect(second).not.toBe(ref);
    expect(
      await rows(
        `select status, closed_at, opened_by, category, created_at, updated_at from core.tickets where ref = $1`,
        [ref],
      ),
    ).toEqual([
      {
        status: "open",
        closed_at: null,
        opened_by: me,
        category: "damage",
        created_at: AT,
        updated_at: AT,
      },
    ]);
    expect(
      await rows(
        `select m.author_id, m.body, m.is_internal, m.author_kind, m.created_at from core.ticket_messages m join core.tickets t on t.id = m.ticket_id where t.ref = $1`,
        [ref],
      ),
    ).toEqual([
      {
        author_id: me,
        body: "Le colis est abîmé.",
        is_internal: false,
        author_kind: "client",
        created_at: AT,
      },
    ]);
  });

  it("another account's order and an unknown code: no_data_found, nothing written", async () => {
    const me = await account();
    const other = await account();
    const theirs = await order({ account: other }, other);
    const before = await count("core.tickets");
    expect(await refused(create({ user: me }, theirs))).toBe("P0002");
    expect(await refused(create({ user: me }, "FG-ZZZZ-ZZZZ"))).toBe("P0002");
    expect(await count("core.tickets")).toBe(before);
  });

  // RV-12 (reviewer S-1): each of the two owner checks has a test that fails without it, not only both together.
  it("the definer's own check alone: a merchant acting for the company cannot open a claim on their PERSONAL order (the writer's policy would let it through)", async () => {
    const m = await account("merchant");
    const c = await company(m);
    const personal = await order({ account: m }, m);
    const before = await count("core.tickets");
    expect(await refused(create({ user: m, company: c }, personal))).toBe("P0002");
    expect(await count("core.tickets")).toBe(before);
  });

  it("the writer's policy alone: as fastgo_claim_writer with a caller set, another person's order and claim are invisible", async () => {
    const me = await account();
    const other = await account();
    const theirs = await order({ account: other }, other);
    const ref = await create({ user: other }, theirs);
    const mine = await order({ account: me }, me);
    const c = new pg.Client({ connectionString: db.url("postgres") });
    await c.connect();
    try {
      await c.query("begin");
      await c.query(
        "select set_config('app.user_id', $1, true), set_config('app.company_id', '', true)",
        [me],
      );
      await c.query("set local role fastgo_claim_writer");
      const seen = (await c.query("select tracking_number from core.orders order by 1")).rows.map(
        (r) => r.tracking_number,
      );
      // CONTROL: the caller's own order is visible, so the empty answers below are not a blind read
      expect(seen).toEqual([mine]);
      expect((await c.query("select ref from core.tickets where ref = $1", [ref])).rows).toEqual(
        [],
      );
      expect((await c.query("select id from core.accounts where id = $1", [other])).rows).toEqual(
        [],
      );
    } finally {
      await c.query("rollback").catch(() => undefined);
      await c.end();
    }
  });

  it("RV-19 RV-20: a closed account, a staff account and a merchant naming a company they are not in: 42501, nothing written", async () => {
    const closed = await account("individual");
    const code = await order({ account: closed }, closed);
    await q(
      `update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null where id = $1`,
      [closed],
    );
    const agent = await account("agent");
    const m = await account("merchant");
    const outsider = await account("merchant");
    const c = await company(m);
    const companyOrder = await order({ company: c }, m);
    const before = await count("core.tickets");
    expect(await refused(create({ user: closed }, code))).toBe("42501");
    expect(await refused(create({ user: agent, role: "agent" }, code))).toBe("42501");
    expect(await refused(create({ user: outsider, company: c }, companyOrder))).toBe("42501");
    expect(await count("core.tickets")).toBe(before);
  });
});

describe("GH-24 S4: who reads a claim (RLS), internal notes never", () => {
  it("EX10 T30: two members of one company both read it, a third company nothing; a member who left reads nothing; an internal note never", async () => {
    const [a, b, third] = [
      await account("merchant"),
      await account("merchant"),
      await account("merchant"),
    ];
    const c = await company(a, b);
    const c3 = await company(third);
    const ref = await create({ user: a, company: c }, await order({ company: c }, a));
    const t = (await ticket(ref)).id;
    const staff = await account("customer_service");
    await q(
      `insert into core.ticket_messages (ticket_id, author_id, body, is_internal, author_kind) values ($1, $2, 'Note interne', true, 'staff')`,
      [t, staff],
    );
    await q(
      `insert into core.ticket_messages (ticket_id, author_id, body, author_kind) values ($1, $2, 'Réponse', 'staff')`,
      [t, staff],
    );
    const read = (who: Caller) => as(who, "select ref from core.tickets");
    const bodies = (who: Caller) =>
      as(who, "select body from core.ticket_messages order by created_at, body");
    expect(await read({ user: a, company: c })).toEqual([{ ref }]);
    expect(await read({ user: b, company: c })).toEqual([{ ref }]);
    expect((await bodies({ user: b, company: c })).map((r) => r.body)).toEqual(
      expect.arrayContaining(["Le colis est abîmé.", "Réponse"]),
    );
    expect((await bodies({ user: a, company: c })).map((r) => r.body)).not.toContain(
      "Note interne",
    );
    expect(await read({ user: third, company: c3 })).toEqual([]);
    expect(await bodies({ user: third, company: c3 })).toEqual([]);
    // A leaves the company: the session names no company any more; opened_by alone gives nothing (the ticket has an order).
    await q("delete from core.company_members where account_id = $1", [a]);
    expect(await read({ user: a, company: "", role: "merchant" })).toEqual([]);
    expect(await bodies({ user: a, role: "merchant" })).toEqual([]);
  });
});

describe("GH-24 S4 T30: the repo filters internal notes in its own query too", () => {
  it("T30: run as a staff actor, whom the RLS lets read every note, the repo still returns none (the second line, testable alone)", async () => {
    const staff = await account("customer_service");
    // an order owned by that account, so the repo's owner filter matches; the RLS gives staff every message, internal ones included
    // a staff account cannot open a claim (42501, tested above): the superuser writes the row
    const code = await order({ account: staff }, staff);
    const orderId = (
      await rows("select id from core.orders where tracking_number = $1", [code])
    )[0]!.id;
    const ref = (
      await rows(
        `insert into core.tickets (order_id, opened_by, category) values ($1, $2, 'other') returning ref`,
        [orderId, staff],
      )
    )[0]!.ref as string;
    const t = (await ticket(ref)).id;
    await q(
      `insert into core.ticket_messages (ticket_id, author_id, body, is_internal, author_kind) values ($1, $2, 'Note interne', true, 'staff')`,
      [t, staff],
    );
    await q(
      `insert into core.ticket_messages (ticket_id, author_id, body, author_kind) values ($1, $2, 'Réponse', 'staff')`,
      [t, staff],
    );
    const app = new Db(db.url("fastgo_app"), 1);
    try {
      const actor = { userId: staff, accountId: staff, role: "customer_service" as const };
      // CONTROL: the RLS alone shows the note to this actor
      const visible = await app.withActor(actor, (tx) =>
        tx.execute(
          sql`select body from core.ticket_messages where ticket_id = ${t}::uuid order by body`,
        ),
      );
      expect(visible.rows.map((r) => (r as { body: string }).body)).toEqual([
        "Note interne",
        "Réponse",
      ]);
      const got = await new ClaimsRepo(app).get(actor, ref);
      expect(got?.messages.map((m) => m.body)).toEqual(["Réponse"]);
    } finally {
      await app.close();
    }
  });
});

describe("GH-24 R804: reply and reopen, the window compared with packages/domain (exactly closed_at + 30 days)", () => {
  it("a reply to a to_complete claim opens it again and moves updated_at; to a resolved one: resolved, then archived at the exact end, nothing written", async () => {
    const me = await account();
    const ref = await create({ user: me }, await order({ account: me }, me));
    await q("update core.tickets set status = 'to_complete' where ref = $1", [ref]);
    const later = new Date(AT.getTime() + 3_600_000);
    expect(await reply({ user: me }, ref, later)).toBe("replied");
    expect(await ticket(ref)).toMatchObject({ status: "open", updated_at: later });
    const closed = new Date(AT.getTime() + 7_200_000);
    await resolve(ref, closed);
    const n = await count(
      "core.ticket_messages m join core.tickets t on t.id = m.ticket_id",
      "t.ref = $1",
      [ref],
    );
    expect(
      await reply({ user: me }, ref, new Date(closed.getTime() + CLAIM_REOPEN_WINDOW_MS - 1)),
    ).toBe("resolved");
    expect(
      await reply({ user: me }, ref, new Date(closed.getTime() + CLAIM_REOPEN_WINDOW_MS)),
    ).toBe("archived");
    expect(
      await count(
        "core.ticket_messages m join core.tickets t on t.id = m.ticket_id",
        "t.ref = $1",
        [ref],
      ),
    ).toBe(n);
    expect((await ticket(ref)).status).toBe("resolved");
  });

  it("reopen: one millisecond before the end reopens (closed_at cleared); at the end archived; not resolved: notClosed, nothing changed", async () => {
    const me = await account();
    const ref = await create({ user: me }, await order({ account: me }, me));
    expect(await reopen({ user: me }, ref, AT)).toBe("notClosed");
    const closed = new Date(AT.getTime() + 60_000);
    await resolve(ref, closed);
    const end = closed.getTime() + CLAIM_REOPEN_WINDOW_MS;
    expect(await reopen({ user: me }, ref, new Date(end))).toBe("archived");
    expect(await ticket(ref)).toMatchObject({ status: "resolved", closed_at: closed });
    expect(await reopen({ user: me }, ref, new Date(end - 1))).toBe("reopened");
    expect(await ticket(ref)).toMatchObject({
      status: "open",
      closed_at: null,
      updated_at: new Date(end - 1),
    });
  });

  it("S3 (Helmi): the window runs from the FIRST close: close day 0, reopen day 29, close day 30, reopen day 31 refused (and a reply: archived)", async () => {
    const me = await account();
    const ref = await create({ user: me }, await order({ account: me }, me));
    const day = 24 * 3_600_000;
    const day0 = new Date(AT.getTime() + 60_000);
    const at = (days: number) => new Date(day0.getTime() + days * day);
    await resolve(ref, day0);
    const r29 = await reopenFull({ user: me }, ref, at(29));
    expect([r29.o_outcome, r29.o_previous_closed_at]).toEqual(["reopened", day0]);
    // the latest close (day 30) does not restart the window: the first one ended at day 30 exactly
    await resolve(ref, at(30));
    expect(await ticket(ref)).toMatchObject({ closed_at: at(30), first_closed_at: day0 });
    expect(await reply({ user: me }, ref, at(30))).toBe("archived");
    const r31 = await reopenFull({ user: me }, ref, at(31));
    expect([r31.o_outcome, r31.o_previous_closed_at]).toEqual(["archived", null]);
    expect(await ticket(ref)).toMatchObject({ status: "resolved", closed_at: at(30) });
    // CONTROL: a claim closed for the first time at day 30 is still reopenable at day 31 (the window is the first close, not the date)
    const other = await create({ user: me }, await order({ account: me }, me));
    await resolve(other, at(30));
    expect((await reopenFull({ user: me }, other, at(31))).o_outcome).toBe("reopened");
  });

  it("S3: the audit row of each reopen keeps the closing time it clears (a date, no text, no name); a refused reopen writes none", async () => {
    const me = await account();
    const ref = await create({ user: me }, await order({ account: me }, me));
    const day = 24 * 3_600_000;
    const day0 = new Date(AT.getTime() + 60_000);
    const at = (days: number) => new Date(day0.getTime() + days * day);
    const app = new Db(db.url("fastgo_app"), 1);
    try {
      const actor = { userId: me, accountId: me, role: "individual" as const };
      const repo = new ClaimsRepo(app);
      await resolve(ref, day0);
      expect(await repo.reopen(actor, ref, at(10))).toBe("reopened");
      await resolve(ref, at(20));
      expect(await repo.reopen(actor, ref, at(25))).toBe("reopened");
      await resolve(ref, at(26));
      expect(await repo.reopen(actor, ref, at(31))).toBe("archived");
    } finally {
      await app.close();
    }
    expect(
      (
        await rows(
          `select details from gestion.audit_events where action = 'claim.reopened' and entity_id = $1 order by at, id`,
          [ref],
        )
      ).map((r) => r.details),
    ).toEqual([
      { previous_closed_at: day0.toISOString() },
      { previous_closed_at: at(20).toISOString() },
    ]);
  });

  it("another account's claim: no_data_found on reply and reopen, nothing written", async () => {
    const me = await account();
    const other = await account();
    const ref = await create({ user: other }, await order({ account: other }, other));
    await resolve(ref, AT);
    const before = await rows("select * from core.tickets where ref = $1", [ref]);
    expect(await refused(reply({ user: me }, ref, AT))).toBe("P0002");
    expect(await refused(reopen({ user: me }, ref, AT))).toBe("P0002");
    expect(await rows("select * from core.tickets where ref = $1", [ref])).toEqual(before);
  });
});

describe("GH-24 B2 RV-20: a close in flight and a claim writer (two connections): the account lock decides, the loser writes nothing", () => {
  // Member A of a company closes while A writes. A's own claim is resolved (it does not block the close); B's claim on a company order is
  // open, and A may answer it (the company's claims), so every writer can race a close that goes through.
  it.each(["create", "reply", "reopen"] as const)(
    "%s waits for the close, then is refused (42501) with nothing written (red if claim_actor drops FOR SHARE)",
    async (writer) => {
      const [a, b] = [await account("merchant"), await account("merchant")];
      const c = await company(a, b);
      await signsIn(b); // QA7: else A is the last who can sign in, and B's claim holds A
      const code = await order({ company: c }, a, "delivered");
      const mine = await create({ user: a, company: c }, code);
      await resolve(mine, AT);
      const theirs = await create({ user: b, company: c }, code);
      const snapshot = async () => ({
        t: await rows("select * from core.tickets order by ref"),
        m: await count("core.ticket_messages"),
      });
      const before = await snapshot();
      const close = await connect({ user: a, company: c });
      expect((await close.query("select core.close_account() as r")).rows[0].r).toBe("closed");
      const at = new Date(AT.getTime() + 1000);
      const who = { user: a, company: c };
      const pending = refused(
        writer === "create"
          ? create(who, code, "x", at)
          : writer === "reply"
            ? reply(who, theirs, at)
            : reopen(who, mine, at),
      );
      await new Promise((r) => setTimeout(r, 300));
      await close.query("commit");
      await close.end();
      expect(await pending).toBe("42501");
      expect(await snapshot()).toEqual(before);
    },
  );

  it("the other way round: a claim being created holds the account FOR SHARE; the close waits, then answers openClaim and erases nothing", async () => {
    const me = await account();
    const code = await order({ account: me }, me, "delivered");
    const writer = await connect({ user: me });
    await writer.query("select core.create_claim($1, 'loss', 'Perdu.', $2)", [
      code,
      AT.toISOString(),
    ]);
    const closing = as({ user: me }, "select core.close_account() as r");
    await new Promise((r) => setTimeout(r, 300));
    await writer.query("commit");
    await writer.end();
    expect((await closing)[0]!.r).toBe("openClaim");
    expect(
      await rows(
        "select status, phone_e164 is not null as phone from core.accounts where id = $1",
        [me],
      ),
    ).toEqual([{ status: "active", phone: true }]);
  });
});

describe("GH-24 B3 (PROVISIONAL, G-26): an unresolved claim blocks the close; a resolved one does not, and its messages are kept", () => {
  it("open and to_complete: openClaim, nothing erased; resolved: closed, every message kept", async () => {
    const me = await account();
    const ref = await create({ user: me }, await order({ account: me }, me, "delivered"));
    const close = () => as({ user: me }, "select core.close_account() as r").then((r) => r[0]!.r);
    expect(await close()).toBe("openClaim");
    await q("update core.tickets set status = 'to_complete' where ref = $1", [ref]);
    expect(await close()).toBe("openClaim");
    expect((await rows("select status from core.accounts where id = $1", [me]))[0]!.status).toBe(
      "active",
    );
    await resolve(ref, new Date());
    expect(await close()).toBe("closed");
    expect(
      await rows(
        `select m.body from core.ticket_messages m join core.tickets t on t.id = m.ticket_id where t.ref = $1`,
        [ref],
      ),
    ).toEqual([{ body: "Le colis est abîmé." }]);
  });

  it("a merchant member is blocked by the claims THEY opened only, not by another member's claim on a company order", async () => {
    const [a, b] = [await account("merchant"), await account("merchant")];
    const c = await company(a, b);
    await signsIn(b);
    await create({ user: b, company: c }, await order({ company: c }, b, "delivered"));
    expect((await as({ user: a, company: c }, "select core.close_account() as r"))[0]!.r).toBe(
      "closed",
    );
    expect((await as({ user: b, company: c }, "select core.close_account() as r"))[0]!.r).toBe(
      "openClaim",
    );
  });
});

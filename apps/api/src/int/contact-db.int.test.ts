import { randomUUID } from "node:crypto";
import {
  ATTACHMENT_TYPES,
  CLAIM_MESSAGE_MAX_CHARS,
  CONTACT_EMAIL_MAX_CHARS,
  CONTACT_NAME_MAX_CHARS,
  MAX_ATTACHMENT_BYTES,
} from "@fastgo/domain";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ContactRepo } from "../contact/contact.repo.ts";
import { Db } from "../db/index.ts";
import { startTestDb, type TestDb } from "./harness.ts";

// GH-27 (0032): the contact tickets in the database. RV-21: the app writes none of the tables and reads none of the new ones; the one
// writer is core.create_contact_request (owner fastgo_claim_writer), one transaction. RV-23: the CHECKs with their NULL cases. A contact
// ticket is never a client's claim. The HTTP side, the file store and the captcha are in contact.int.test.ts.

let db: TestDb;
let appDb: Db;
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);
const rows = async (text: string, values: unknown[] = []) =>
  (await q(text, values)).rows as Record<string, any>[]; // eslint-disable-line @typescript-eslint/no-explicit-any
const count = async (table: string, where = "true", values: unknown[] = []) =>
  Number((await q(`select count(*) as n from ${table} where ${where}`, values)).rows[0].n);

beforeAll(async () => {
  db = await startTestDb();
  appDb = new Db(db.url("fastgo_app"), 2);
}, 240_000);
afterAll(async () => {
  await appDb?.close();
  await db?.stop();
});

type Caller = { user: string; company?: string; role?: string };
/** One statement as a login (the app by default) with the identity of one request, committed; the pg error is thrown as is. */
async function as(
  who: Caller,
  text: string,
  values: unknown[] = [],
  login: "fastgo_app" | "fastgo_worker" | "postgres" = "fastgo_app",
  role?: string,
) {
  const c = new pg.Client({ connectionString: db.url(login) });
  await c.connect();
  try {
    await c.query("begin");
    if (role) await c.query(`set local role ${role}`);
    await c.query(
      "select set_config('app.user_id', $1, true), set_config('app.company_id', $2, true), set_config('app.role', $3, true)",
      [who.user, who.company ?? "", who.role ?? (who.user ? "individual" : "")],
    );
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
const nobody: Caller = { user: "" };
/** The writer itself, as the definer runs (superuser connection, SET ROLE): what its policies allow without the definer. */
const asWriter = (text: string, values: unknown[] = [], who: Caller = nobody) =>
  as(who, text, values, "postgres", "fastgo_claim_writer");
const refused = async (work: Promise<unknown>) =>
  work.then(
    () => "ok",
    (e: { code?: string }) => e.code,
  );

let seq = 0;
async function customer(): Promise<string> {
  seq += 1;
  const id = randomUUID();
  await q(
    `insert into core.accounts (id, kind, role, full_name, phone_e164) values ($1, 'customer', 'individual', 'Client Test', $2)`,
    [id, `+2162050${String(1000 + seq)}`],
  );
  return id;
}
async function orderOf(owner: string): Promise<string> {
  seq += 1;
  const tracking = `FG-K${String(seq).padStart(3, "0")}-0000`;
  const addr = (
    await q(
      `insert into core.addresses (owner_account_id, line, archived_at) values ($1, 'Rue Test', now()) returning id`,
      [owner],
    )
  ).rows[0].id;
  const rec = (
    await q(
      `insert into core.recipients (owner_account_id, name, phone_e164, address_id, archived_at)
       values ($1, 'Destinataire Test', '+21620000088', $2, now()) returning id`,
      [owner, addr],
    )
  ).rows[0].id;
  await q(
    `insert into core.orders (tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes,
                              pickup_address_id, recipient_id)
     values ($1, $2, $2, 'standard', 'cashPickup', 'sender', 5000, $3, $4)`,
    [tracking, owner, addr, rec],
  );
  return tracking;
}

const AT = new Date(Date.UTC(2026, 11, 13, 9, 30));
const KEY = () => `contact/${randomUUID()}`;
const SHA = "b".repeat(64);
type Args = {
  type?: string;
  name?: string;
  phone?: string;
  email?: string;
  code?: string | null;
  body?: string;
  file?: { key: string; mime: string; size: number; sha: string } | null;
  at?: Date | null;
};
const call = (a: Args = {}) =>
  as(
    nobody,
    `select o_ref, o_received_at from core.create_contact_request($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      a.type ?? "question",
      a.name ?? "Salma Test",
      a.phone ?? "+21620111222",
      a.email ?? "salma@example.tn",
      a.code ?? null,
      a.body ?? "Bonjour, une question.",
      a.file?.key ?? null,
      a.file?.mime ?? null,
      a.file?.size ?? null,
      a.file?.sha ?? null,
      a.at === undefined ? AT.toISOString() : a.at,
    ],
  ).then((r) => r[0] as { o_ref: string; o_received_at: Date });
const ticketOf = async (ref: string) =>
  (await rows("select * from core.tickets where ref = $1", [ref]))[0]!;
const totals = async () => ({
  tickets: await count("core.tickets"),
  messages: await count("core.ticket_messages"),
  contacts: await count("core.ticket_contacts"),
  files: await count("core.files"),
  links: await count("core.ticket_files"),
  audit: await count("gestion.audit_events", "action = 'contact.created'"),
});

describe("GH-27: core.create_contact_request writes one request in one transaction", () => {
  it("the ticket (contact, open, no account), the text as first message, the contact row, the file and its link, the audit", async () => {
    const key = KEY();
    const r = await call({
      type: "claim",
      code: null,
      file: { key, mime: "image/png", size: 1234, sha: SHA },
    });
    expect(r.o_ref).toMatch(/^T-[0-9]{4,}$/);
    expect(new Date(r.o_received_at).toISOString()).toBe(AT.toISOString());
    const t = await ticketOf(r.o_ref);
    expect(t).toMatchObject({
      category: "contact",
      status: "open",
      opened_by: null,
      order_id: null,
      closed_at: null,
    });
    expect(new Date(t.created_at).toISOString()).toBe(AT.toISOString());
    expect(
      await rows(
        "select author_id, author_kind, body, is_internal from core.ticket_messages where ticket_id = $1",
        [t.id],
      ),
    ).toEqual([
      {
        author_id: null,
        author_kind: "contact",
        body: "Bonjour, une question.",
        is_internal: false,
      },
    ]);
    expect(
      await rows(
        "select request_type, name, phone_e164, email, tracking_code from core.ticket_contacts where ticket_id = $1",
        [t.id],
      ),
    ).toEqual([
      {
        request_type: "claim",
        name: "Salma Test",
        phone_e164: "+21620111222",
        email: "salma@example.tn",
        tracking_code: null,
      },
    ]);
    expect(
      await rows(
        "select f.storage_key, f.mime_type, f.size_bytes, f.sha256, f.scanned_at from core.files f join core.ticket_files l on l.file_id = f.id where l.ticket_id = $1",
        [t.id],
      ),
    ).toEqual([
      { storage_key: key, mime_type: "image/png", size_bytes: 1234, sha256: SHA, scanned_at: null },
    ]);
    // RV-18: the audit event names the ticket and nothing personal.
    const audit = await rows(
      "select actor_id, actor_role, entity, entity_id, details from gestion.audit_events where entity_id = $1",
      [r.o_ref],
    );
    expect(audit).toEqual([
      {
        actor_id: null,
        actor_role: null,
        entity: "ticket",
        entity_id: r.o_ref,
        details: { file: true, order_linked: false },
      },
    ]);
    expect(JSON.stringify(audit)).not.toMatch(/Salma|21620111222|example\.tn|Bonjour/);
  });

  it("a code that matches an order links it; one that matches none is kept as written with no order", async () => {
    const owner = await customer();
    const code = await orderOf(owner);
    const linked = await ticketOf((await call({ code })).o_ref);
    expect(linked.order_id).not.toBeNull();
    expect(
      (await rows("select tracking_number from core.orders where id = $1", [linked.order_id]))[0]
        ?.tracking_number,
    ).toBe(code);
    const none = await ticketOf((await call({ code: "FG-ZZZZ-9999" })).o_ref);
    expect(none.order_id).toBeNull();
    expect(
      (
        await rows("select tracking_code from core.ticket_contacts where ticket_id = $1", [none.id])
      )[0]?.tracking_code,
    ).toBe("FG-ZZZZ-9999");
  });

  it("the repo (the app login, no actor) calls it and reads the reference back", async () => {
    const r = await new ContactRepo(appDb).create(
      {
        type: "quote",
        name: "Repo Test",
        phone: "+21620111333",
        email: "r@example.tn",
        trackingCode: null,
        body: "Un devis ?",
        file: null,
        locale: "en",
        receipt: true,
      },
      AT,
    );
    expect(r.ref).toMatch(/^T-/);
    const id = (await ticketOf(r.ref)).id;
    expect(
      await rows("select locale from core.ticket_contacts where ticket_id = $1", [id]),
    ).toEqual([{ locale: "en" }]);
    expect(await count("core.outbox", "payload->>'ticket_id' = $1", [id])).toBe(1);
    expect(r.receivedAt.toISOString()).toBe(AT.toISOString());
  });

  it("all or nothing: a CHECK that fails in the last insert leaves no ticket, message, contact, file or audit row", async () => {
    const before = await totals();
    // The file row is the last write before the audit: a size the CHECK refuses rolls back the ticket, the message and the contact.
    expect(
      await refused(
        call({ file: { key: KEY(), mime: "image/png", size: MAX_ATTACHMENT_BYTES + 1, sha: SHA } }),
      ),
    ).toBe("23514");
    expect(
      await refused(
        call({ file: { key: KEY(), mime: "image/png", size: null as never, sha: SHA } }),
      ),
    ).toBe("22023");
    expect(await refused(call({ at: null }))).toBe("22004");
    expect(await totals()).toEqual(before);
  });
});

describe("GH-27 RV-23 RV-22: the CHECKs, last line behind the service, with their NULL cases", () => {
  it("tickets: account and order may be NULL only for `contact`, and a contact ticket has no account", async () => {
    const owner = await customer();
    const code = await orderOf(owner);
    const orderId = (
      await rows("select id from core.orders where tracking_number = $1", [code])
    )[0]!.id;
    const insert = (category: string, openedBy: string | null, order: string | null) =>
      refused(
        q("insert into core.tickets (order_id, opened_by, category) values ($1, $2, $3)", [
          order,
          openedBy,
          category,
        ]),
      );
    expect(await insert("damage", null, orderId)).toBe("23514");
    expect(await insert("damage", owner, null)).toBe("23514");
    expect(await insert("damage", null, null)).toBe("23514");
    expect(await insert("damage", owner, orderId)).toBe("ok");
    expect(await insert("contact", null, null)).toBe("ok");
    expect(await insert("contact", null, orderId)).toBe("ok");
    expect(await insert("contact", owner, orderId)).toBe("23514");
  });

  it("ticket_messages: exactly the `contact` messages have no author", async () => {
    const { o_ref } = await call();
    const t = await ticketOf(o_ref);
    const owner = await customer();
    const insert = (author: string | null, kind: string) =>
      refused(
        q(
          "insert into core.ticket_messages (ticket_id, author_id, author_kind, body) values ($1, $2, $3, 'x')",
          [t.id, author, kind],
        ),
      );
    expect(await insert(null, "client")).toBe("23514");
    expect(await insert(null, "staff")).toBe("23514");
    expect(await insert(owner, "contact")).toBe("23514");
    expect(await insert(null, "contact")).toBe("ok");
    expect(await insert(owner, "client")).toBe("ok");
  });

  it("ticket_contacts: the domain caps (code points), the phone, the tracking code with NULL allowed, the type list", async () => {
    const base = {
      name: "A",
      phone: "+21620111222",
      email: "a@b.tn",
      code: null as string | null,
      type: "question",
    };
    const insert = async (over: Partial<typeof base>) => {
      const v = { ...base, ...over };
      const t = (
        await rows("insert into core.tickets (category) values ('contact') returning id")
      )[0]!.id;
      return refused(
        q(
          "insert into core.ticket_contacts (ticket_id, request_type, name, phone_e164, email, tracking_code) values ($1, $2, $3, $4, $5, $6)",
          [t, v.type, v.name, v.phone, v.email, v.code],
        ),
      );
    };
    expect(await insert({})).toBe("ok"); // tracking_code NULL passes (RV-23)
    expect(await insert({ code: "FG-AB12-CD34" })).toBe("ok");
    expect(await insert({ code: "fg-ab12-cd34" })).toBe("23514");
    expect(await insert({ code: "" })).toBe("23514");
    expect(await insert({ name: "😀".repeat(CONTACT_NAME_MAX_CHARS) })).toBe("ok");
    expect(await insert({ name: "😀".repeat(CONTACT_NAME_MAX_CHARS + 1) })).toBe("23514");
    expect(await insert({ name: "" })).toBe("23514");
    const email = (n: number) => `${"a".repeat(n - 7)}@b.tn.x`;
    expect(await insert({ email: email(CONTACT_EMAIL_MAX_CHARS) })).toBe("ok");
    expect(await insert({ email: email(CONTACT_EMAIL_MAX_CHARS + 1) })).toBe("23514");
    expect(await insert({ email: "nope" })).toBe("23514");
    expect(await insert({ phone: "+2162011122" })).toBe("23514");
    expect(await insert({ type: "spam" })).toBe("23514");
  });

  it("files: MAX_ATTACHMENT_BYTES passes and one byte more fails, the domain's type list exactly, a random key, a sha256", async () => {
    const insert = (o: { key?: string; mime?: string; size?: number; sha?: string }) =>
      refused(
        q(
          "insert into core.files (storage_key, mime_type, size_bytes, sha256) values ($1, $2, $3, $4)",
          [o.key ?? KEY(), o.mime ?? "image/jpeg", o.size ?? 10, o.sha ?? SHA],
        ),
      );
    expect(await insert({ size: MAX_ATTACHMENT_BYTES })).toBe("ok");
    expect(await insert({ size: MAX_ATTACHMENT_BYTES + 1 })).toBe("23514");
    expect(await insert({ size: 0 })).toBe("23514");
    for (const mime of ATTACHMENT_TYPES) expect(await insert({ mime }), mime).toBe("ok");
    for (const mime of ["image/gif", "text/html", "application/octet-stream"])
      expect(await insert({ mime }), mime).toBe("23514");
    expect(await insert({ key: "contact/../../etc/passwd" })).toBe("23514");
    expect(await insert({ key: "contact/photo.jpg" })).toBe("23514");
    expect(await insert({ sha: "B".repeat(64) })).toBe("23514");
  });

  it("the message cap of 0031 holds for the request text too (CLAIM_MESSAGE_MAX_CHARS)", async () => {
    expect(await refused(call({ body: "😀".repeat(CLAIM_MESSAGE_MAX_CHARS) }))).toBe("ok");
    expect(await refused(call({ body: "😀".repeat(CLAIM_MESSAGE_MAX_CHARS + 1) }))).toBe("23514");
  });
});

describe("GH-27 RV-21: the app login writes none of it and reads none of the new tables", () => {
  it("no INSERT, UPDATE or SELECT on files, ticket_files, ticket_contacts; no INSERT on tickets and messages", async () => {
    const { o_ref } = await call({ file: { key: KEY(), mime: "image/jpeg", size: 10, sha: SHA } });
    const t = await ticketOf(o_ref);
    const staff: Caller = { user: randomUUID(), role: "admin" };
    for (const table of ["core.files", "core.ticket_files", "core.ticket_contacts"]) {
      expect(await refused(as(staff, `select * from ${table}`)), table).toBe("42501");
      expect(await refused(as(nobody, `select * from ${table}`)), table).toBe("42501");
    }
    expect(
      await refused(
        as(
          nobody,
          "insert into core.files (storage_key, mime_type, size_bytes, sha256) values ($1, 'image/png', 1, $2)",
          [KEY(), SHA],
        ),
      ),
    ).toBe("42501");
    expect(await refused(as(nobody, "update core.files set scanned_at = now()"))).toBe("42501");
    expect(
      await refused(as(nobody, "insert into core.tickets (category) values ('contact')")),
    ).toBe("42501");
    expect(
      await refused(
        as(
          nobody,
          "insert into core.ticket_messages (ticket_id, author_kind, body) values ($1, 'contact', 'x')",
          [t.id],
        ),
      ),
    ).toBe("42501");
    expect(
      await refused(
        as(
          nobody,
          "insert into core.ticket_contacts (ticket_id, request_type, name, phone_e164, email) values ($1, 'question', 'A', '+21620111222', 'a@b.tn')",
          [t.id],
        ),
      ),
    ).toBe("42501");
  });

  it("the owner of the order a contact request names does not see it; staff do (#44)", async () => {
    const owner = await customer();
    const code = await orderOf(owner);
    const { o_ref } = await call({ code });
    const client: Caller = { user: owner };
    expect(await as(client, "select ref from core.tickets where ref = $1", [o_ref])).toEqual([]);
    expect(
      await as(
        client,
        "select m.id from core.ticket_messages m join core.tickets t on t.id = m.ticket_id where t.ref = $1",
        [o_ref],
      ),
    ).toEqual([]);
    expect(
      await as(
        { user: randomUUID(), role: "customer_service" },
        "select ref from core.tickets where ref = $1",
        [o_ref],
      ),
    ).toEqual([{ ref: o_ref }]);
  });

  // Review S4: contact tickets follow the route table (technique-api.md, /v1/tickets): the four roles of core.staff_handles_tickets()
  // read them and their messages; every other staff role reads none. The claim arm is 0031's and is checked in the same test.
  const HANDLERS = ["customer_service", "agent", "operations", "admin"];
  const OTHER_STAFF = ["accountant", "logistics", "management"];
  it("S4: Service client, Agent, Opérations and Admin read a contact ticket and its message; Comptable, Logistique and Direction read neither", async () => {
    const owner = await customer();
    const code = await orderOf(owner);
    const { o_ref } = await call({ code, body: "Texte du formulaire public" });
    // a claim on the same order, for the arm that must not change (DR21: Dir, Log and Cpt keep their view on claims)
    const orderId = (await q("select id from core.orders where tracking_number = $1", [code]))
      .rows[0].id;
    const claim = (
      await q(
        `insert into core.tickets (order_id, opened_by, category) values ($1, $2, 'damage') returning id`,
        [orderId, owner],
      )
    ).rows[0].id;
    await q(
      `insert into core.ticket_messages (ticket_id, author_id, author_kind, body) values ($1, $2, 'client', 'Colis abîmé')`,
      [claim, owner],
    );
    const readContact = (role: string) =>
      as(
        { user: randomUUID(), role },
        `select 'ticket' as what, t.ref as ref from core.tickets t where t.ref = $1
         union all
         select 'message', m.body from core.ticket_messages m where m.body = 'Texte du formulaire public'`,
        [o_ref],
      );
    for (const role of HANDLERS)
      expect(await readContact(role), role).toEqual([
        { what: "ticket", ref: o_ref },
        { what: "message", ref: "Texte du formulaire public" },
      ]);
    for (const role of OTHER_STAFF) expect(await readContact(role), role).toEqual([]);
    // the same count, without a join or a filter on the ref: no contact row at all
    for (const role of OTHER_STAFF) {
      const r = await as(
        { user: randomUUID(), role },
        `select (select count(*) from core.tickets where category = 'contact')::int as tickets,
                (select count(*) from core.ticket_messages where author_kind = 'contact')::int as messages`,
      );
      expect(r, role).toEqual([{ tickets: 0, messages: 0 }]);
    }
    // the claim arm is unchanged: every staff role of staff_reads_customers still reads the claim and its message
    for (const role of [...HANDLERS, ...OTHER_STAFF, "logistics"])
      expect(
        await as(
          { user: randomUUID(), role },
          `select t.id, m.body from core.tickets t join core.ticket_messages m on m.ticket_id = t.id where t.id = $1`,
          [claim],
        ),
        role,
      ).toEqual([{ id: claim, body: "Colis abîmé" }]);
    // the owner reads the claim and its message, never the contact ticket (unchanged by 0032)
    expect(
      await as({ user: owner }, "select body from core.ticket_messages where ticket_id = $1", [
        claim,
      ]),
    ).toEqual([{ body: "Colis abîmé" }]);
  });

  it("S4: a later staff answer on a contact ticket is read by the same four roles only", async () => {
    const { o_ref } = await call({ body: "Question publique" });
    const id = (await q("select id from core.tickets where ref = $1", [o_ref])).rows[0].id;
    const staffId = await customer(); // any account id: the message needs an author
    await q(
      `insert into core.ticket_messages (ticket_id, author_id, author_kind, body) values ($1, $2, 'staff', 'Réponse de GOFAST')`,
      [id, staffId],
    );
    const read = (role: string) =>
      as(
        { user: randomUUID(), role },
        "select body from core.ticket_messages where ticket_id = $1 order by created_at",
        [id],
      );
    for (const role of HANDLERS)
      expect(
        (await read(role)).map((r) => r.body),
        role,
      ).toHaveLength(2);
    for (const role of OTHER_STAFF) expect(await read(role), role).toEqual([]);
  });

  it("only the app may call the definer, and it belongs to fastgo_claim_writer; the order lookup is the writer's only", async () => {
    const r = await rows(
      `select p.proname, pg_get_userbyid(p.proowner) as owner, p.proconfig::text as cfg,
              has_function_privilege('fastgo_app', p.oid, 'execute') as app,
              has_function_privilege('fastgo_claim_writer', p.oid, 'execute') as writer,
              has_function_privilege('fastgo_worker', p.oid, 'execute') as worker,
              has_function_privilege('fastgo_readonly', p.oid, 'execute') as ro
         from pg_proc p where p.pronamespace = 'core'::regnamespace and p.proname in ('create_contact_request', 'contact_order_id') order by 1`,
    );
    expect(r.map(({ cfg: _cfg, ...x }) => x)).toEqual([
      {
        proname: "contact_order_id",
        owner: "fastgo_public_reader",
        app: false,
        writer: true,
        worker: false,
        ro: false,
      },
      {
        proname: "create_contact_request",
        owner: "fastgo_claim_writer",
        app: true,
        writer: true,
        worker: false,
        ro: false,
      },
    ]);
    for (const f of r) expect(f.cfg).toContain("search_path=pg_catalog, core, pg_temp");
    expect(await refused(as(nobody, "select core.contact_order_id('FG-AAAA-BBBB')"))).toBe("42501");
  });
});

describe("GH-27: the writer's policies, without the definer", () => {
  it("writes a contact ticket only with no account, open; never a contact message as `staff`, an internal note or with an author", async () => {
    const owner = await customer();
    const id = randomUUID();
    const ticket = (openedBy: string | null, status = "open") =>
      refused(
        asWriter(
          "insert into core.tickets (id, ref, opened_by, category, status) values ($1, core.ticket_ref(nextval('core.ticket_ref_seq')), $2, 'contact', $3)",
          [randomUUID(), openedBy, status],
        ),
      );
    expect(await ticket(null, "resolved")).toBe("42501");
    expect(await ticket(owner)).toBe("42501");
    expect(
      await refused(
        asWriter(
          "insert into core.tickets (id, ref, opened_by, category) values ($1, core.ticket_ref(nextval('core.ticket_ref_seq')), null, 'contact')",
          [id],
        ),
      ),
    ).toBe("ok");
    // `is_internal` is not even granted (0031): its default, false, applies unless the statement names it.
    const message = (author: string | null, kind: string, internal = false) =>
      refused(
        internal
          ? asWriter(
              "insert into core.ticket_messages (ticket_id, author_id, author_kind, body, is_internal) values ($1, $2, $3, 'x', true)",
              [id, author, kind],
            )
          : asWriter(
              "insert into core.ticket_messages (ticket_id, author_id, author_kind, body) values ($1, $2, $3, 'x')",
              [id, author, kind],
            ),
      );
    expect(await message(null, "staff")).toBe("42501");
    expect(await message(null, "client")).toBe("42501");
    expect(await message(null, "contact", true)).toBe("42501");
    expect(await message(owner, "contact")).toBe("42501");
    expect(await message(null, "contact")).toBe("ok");
  });

  it("writes no scanned file, audits only an anonymous contact.created, and reads no contact ticket back", async () => {
    expect(
      await refused(
        asWriter(
          "insert into core.files (storage_key, mime_type, size_bytes, sha256, scanned_at) values ($1, 'image/png', 1, $2, now())",
          [KEY(), SHA],
        ),
      ),
    ).toBe("42501");
    expect(
      await refused(
        asWriter(
          "insert into gestion.audit_events (action, entity) values ('contact.created', 'ticket')",
        ),
      ),
    ).toBe("ok");
    expect(
      await refused(
        asWriter(
          "insert into gestion.audit_events (action, entity) values ('claim.reopened', 'ticket')",
        ),
      ),
    ).toBe("42501");
    expect(
      await refused(
        asWriter(
          "insert into gestion.audit_events (actor_id, action, entity) values ($1, 'contact.created', 'ticket')",
          [randomUUID()],
        ),
      ),
    ).toBe("42501");
    const owner = await customer();
    const code = await orderOf(owner);
    const contact = await ticketOf((await call({ code })).o_ref);
    const orderId = contact.order_id as string;
    const claim = (
      await rows(
        "insert into core.tickets (order_id, opened_by, category) values ($1, $2, 'damage') returning id",
        [orderId, owner],
      )
    )[0]!.id;
    // As the order's owner, the writer sees the owner's claim on that order and not the contact ticket that names the same order.
    expect(
      await asWriter("select id from core.tickets where order_id = $1", [orderId], { user: owner }),
    ).toEqual([{ id: claim }]);
    expect(await refused(asWriter("select * from core.ticket_contacts"))).toBe("42501");
    expect(await refused(asWriter("select * from core.files"))).toBe("42501");
  });
});

describe("FE-06 R904 (0164): the receipt's language, its outbox row and what the worker reads", () => {
  const receipts = () =>
    rows("select payload from core.outbox where topic = 'email.contactReceipt'");
  const full = (locale: string | null, receipt: boolean | null, email = "salma@example.tn") =>
    as(
      nobody,
      `select o_ref from core.create_contact_request('question', 'Salma Test', '+21620111222', $1, null, 'Bonjour',
                                                      null, null, null, null, $2, $3, $4)`,
      [email, AT.toISOString(), locale, receipt],
    ).then((r) => r[0]!.o_ref as string);
  const payload = (id: string | null, login: "fastgo_app" | "fastgo_worker" = "fastgo_worker") =>
    as(nobody, "select core.email_contact_receipt_payload($1) as p", [id], login).then(
      (r) => r[0]!.p as unknown,
    );
  const localeOf = async (ref: string) =>
    (
      await rows("select locale from core.ticket_contacts where ticket_id = $1", [
        (await ticketOf(ref)).id,
      ])
    )[0]!.locale;

  it("the old 11-argument call still works, keeps fr and queues nothing", async () => {
    const before = await receipts();
    const r = await call();
    expect(await localeOf(r.o_ref)).toBe("fr");
    expect(await receipts()).toEqual(before);
  });

  it("with p_receipt: one row with the ticket id only; the worker reads the address, language and reference", async () => {
    await q("delete from core.outbox");
    const ref = await full("ar", true, "amel@example.test");
    const id = (await ticketOf(ref)).id as string;
    expect(await localeOf(ref)).toBe("ar");
    expect(await receipts()).toEqual([{ payload: { ticket_id: id } }]);
    expect(await payload(id)).toEqual({
      email: "amel@example.test",
      locale: "ar",
      reference: ref,
      created_at: expect.any(String),
    });
    await full("en", false);
    expect(await receipts()).toHaveLength(1);
  });

  it("RV-23: a NULL p_locale or p_receipt is refused, and so is another language; nothing written", async () => {
    const before = await totals();
    expect(await refused(full(null, true))).toBe("22004");
    expect(await refused(full("fr", null))).toBe("22004");
    expect(await refused(full("de", true))).toBe("23514");
    expect(await totals()).toEqual(before);
  });

  it("the payload definer is null for a claim ticket and for no ticket, and runs for the worker only", async () => {
    const owner = await customer();
    const tracking = await orderOf(owner);
    const claim = randomUUID();
    await q(
      `insert into core.tickets (id, ref, order_id, opened_by, category)
       select $1, 'T-990001', id, $2, 'damaged' from core.orders where tracking_number = $3`,
      [claim, owner, tracking],
    );
    expect(await payload(claim)).toBeNull();
    expect(await payload(randomUUID())).toBeNull();
    expect(await payload(null)).toBeNull();
    expect(await refused(payload(claim, "fastgo_app"))).toBe("42501");
  });

  it("RV-21: the writer adds a receipt row to the outbox and no other topic", async () => {
    const insert = (topic: string) =>
      refused(asWriter("insert into core.outbox (topic, payload) values ($1, '{}')", [topic]));
    expect(await insert("email.orderConfirmation")).toBe("42501");
    expect(await insert("live")).toBe("42501");
    expect(await insert("email.contactReceipt")).toBe("ok");
    expect(await refused(asWriter("select id from core.outbox"))).toBe("42501");
  });
});

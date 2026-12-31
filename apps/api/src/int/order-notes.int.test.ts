import { createHash, randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MemoryFileStore } from "../files/file-store.ts";
import { approveContract } from "./approve-contract.ts";
import { account, asApp, codeOf } from "./cash-seed.ts";
import { type Env, ORIGIN, startDelivery } from "./driver-delivery-setup.ts";

// ZB7 (0186): the internal notes of the staff on an order. Fake names, fake phones.

/** DR03: who opens an order. */
const STAFF = ["operations", "agent", "logistics", "customer_service", "admin"] as const;
const MARKER = "ZB7-marqueur-9f3ka1";
/** A field or a word of the note's data in an answer. */
const NOTE_DATA = /"(notes|[a-z_]+_notes?|notes?_[a-z_]+|author_name)"\s*:/i; // "note" alone is an address's

let env: Env;
beforeAll(async () => {
  env = await startDelivery({
    files: new MemoryFileStore(),
    vapidPublicKey: "test-key",
    sharedIdempotency: true,
    merchants: true,
  });
}, 240_000);
afterAll(async () => env?.stop());

type S = { id: string; cookie: string };
let ips = 0;
const call = async (
  method: "GET" | "POST",
  url: string,
  o: { s?: S | null; bearer?: string; body?: unknown; key?: string } = {},
) => {
  ips += 1; // one address per call: the public limits are not what is tested here
  const r = await env.app.inject({
    method,
    url,
    remoteAddress: `10.186.${Math.floor(ips / 250)}.${ips % 250}`,
    payload: o.body as object | undefined,
    headers: {
      origin: ORIGIN,
      ...(method === "POST" ? { "idempotency-key": o.key ?? randomUUID() } : {}),
      ...(o.s ? { cookie: `session=${o.s.cookie}` } : {}),
      ...(o.bearer ? { authorization: `Bearer ${o.bearer}` } : {}),
    },
  });
  return {
    status: r.statusCode,
    cache: r.headers["cache-control"],
    text: r.body,
    raw: r.rawPayload,
    type: String(r.headers["content-type"] ?? ""),
  };
};
type Res = Awaited<ReturnType<typeof call>>;
const json = (r: Res) => JSON.parse(r.text);
const read = (s: S | null, order: string) => call("GET", `/v1/orders/${order}/notes`, { s });
const add = (s: S | null, order: string, text: string, key?: string) =>
  call("POST", `/v1/orders/${order}/notes`, { s, body: { text }, key });
const rows = async (order: string) =>
  (await env.q("select * from core.order_notes where order_id = $1 order by seq", [order])).rows;
const named = async (role: string, name = `Agent ${role}`) => {
  const s = await env.staff(role);
  await env.q("update core.accounts set full_name = $2 where id = $1", [s.id, name]);
  return s;
};
const order = async (o: { merchant?: boolean } = {}) => {
  const d = await env.driver();
  const made = await env.delivery(d.id, { n: 1, ...o });
  // what the order's own reads ask of a row (the seed leaves it out)
  await env.q(
    "update core.orders set pickup_slot_start = '2026-12-20 08:00Z', pickup_slot_end = '2026-12-20 10:00Z' where id = $1",
    [made.order],
  );
  return { d, ...made };
};
const problem = (r: Res) => [r.status, json(r).error?.code, json(r).error?.fields];

describe("ZB7 the staff who open an order (DR03) add and read its notes", () => {
  it("ZB7 DR03 each role adds and reads; the newest first, signed, never cached", async () => {
    const o = await order();
    const expected: unknown[] = [];
    for (const role of STAFF) {
      const s = await named(role);
      const made = await add(s, o.order, `  note de ${role}  `);
      expect(made.status, made.text).toBe(201);
      expect(Object.keys(json(made)).sort()).toEqual(["created_at", "id"]);
      expect(json(made).created_at).toBe(env.iso());
      expected.unshift({
        id: json(made).id,
        text: `note de ${role}`,
        author_name: `Agent ${role}`,
        created_at: env.iso(),
      });
      const got = await read(s, o.order);
      expect([got.status, got.cache], got.text).toEqual([200, "no-store"]);
      expect(json(got)).toEqual({ items: expected });
    }
  });

  it("ZB7 an author with no name is null; an order in a final state takes a note", async () => {
    const o = await order();
    const s = await env.staff("agent");
    await env.q("update core.accounts set full_name = null where id = $1", [s.id]);
    await env.q("update core.orders set status = 'canceled' where id = $1", [o.order]);
    expect((await add(s, o.order, "après la fin")).status).toBe(201);
    expect(json(await read(s, o.order)).items[0]).toMatchObject({ author_name: null });
  });

  it("ZB7 every other role, a customer, a merchant, a driver and no session are refused", async () => {
    const o = await order({ merchant: true });
    for (const role of ["management", "accountant", "cashier", "hr", "individual", "merchant"]) {
      const id = await account(env.testDb, role);
      // a merchant with no company cannot sign in
      if (role === "merchant")
        await env.q(
          `insert into core.company_members (company_id, account_id, role)
           select owner_company_id, $2, 'admin' from core.orders where id = $1`,
          [o.order, id],
        );
      const s = await env.session(id);
      for (const r of [await read(s, o.order), await add(s, o.order, "non")])
        expect([r.status, json(r).error.code], role).toEqual([403, "ACCESS_DENIED"]);
    }
    for (const r of [
      await call("GET", `/v1/orders/${o.order}/notes`, { bearer: o.d.bearer }),
      await call("POST", `/v1/orders/${o.order}/notes`, {
        bearer: o.d.bearer,
        body: { text: "non" },
      }),
    ])
      expect(r.status, r.text).toBe(401); // the notes routes take no bearer
    const web = await env.session(o.d.id, true, { deviceId: o.d.device, bearer: false });
    for (const r of [await read(web, o.order), await add(web, o.order, "non")])
      expect(r.status, r.text).toBe(403);
    expect((await read(null, o.order)).status).toBe(401);
    expect((await add(null, o.order, "non")).status).toBe(401);
    expect(await rows(o.order)).toEqual([]);
  });

  it("ZB7 RV-19 the definers check the stored role of an active staff account", async () => {
    const o = await order();
    const s = await named("agent");
    expect((await add(s, o.order, "avant")).status).toBe(201);
    const list = (user: string, role: string) =>
      codeOf(asApp(env.testDb, { user, role }, "select core.order_note_list($1)", [o.order]));
    const write = (user: string, role: string) =>
      codeOf(
        asApp(env.testDb, { user, role }, "select core.add_order_note($1, 'x', now(), 100)", [
          o.order,
        ]),
      );
    // what the session says is agent, what the database holds is not
    await env.q("update core.accounts set role = 'accountant' where id = $1", [s.id]);
    expect(await list(s.id, "agent")).toBe("42501");
    expect(await write(s.id, "agent")).toBe("42501");
    for (const r of [await read(s, o.order), await add(s, o.order, "après")])
      expect([401, 403], r.text).toContain(r.status);
    const gone = await account(env.testDb, "agent", "closed");
    expect(await list(gone, "agent")).toBe("42501");
    expect(await write(gone, "agent")).toBe("42501");
    expect(await list(randomUUID(), "admin")).toBe("42501");
    expect((await rows(o.order)).length).toBe(1);
  });

  it("ZB7 an unknown order is 404; a blank, too long or NUL text is 400 and nothing is written", async () => {
    const o = await order();
    const s = await named("operations");
    const unknown = randomUUID();
    for (const r of [await read(s, unknown), await add(s, unknown, "x")])
      expect([r.status, json(r).error.code]).toEqual([404, "NOT_FOUND"]);
    const field = (reason: string) => [400, "VALIDATION_FAILED", [{ name: "text", reason }]];
    expect(problem(await add(s, o.order, "   \n "))).toEqual(field("required"));
    expect(problem(await add(s, o.order, "a\u0000b"))).toEqual(field("invalid"));
    expect((await add(s, o.order, "a".repeat(1001))).status).toBe(400);
    expect(await rows(o.order)).toEqual([]);
    expect((await add(s, o.order, "a".repeat(1000))).status).toBe(201);
  });

  it("ZB7 a replayed Idempotency-Key writes once, and the kept answer holds no text", async () => {
    const o = await order();
    const s = await named("customer_service");
    const key = randomUUID();
    const first = await add(s, o.order, `${MARKER} rejouée`, key);
    const again = await add(s, o.order, `${MARKER} rejouée`, key);
    expect([first.status, again.status]).toEqual([201, 201]);
    expect(json(again)).toEqual(json(first));
    expect(await rows(o.order)).toHaveLength(1);
    const kept = await env.q(
      "select to_jsonb(k)::text as t from core.idempotency_keys k where to_jsonb(k)::text like $1",
      [`%${json(first).id}%`],
    );
    expect(kept.rows).toHaveLength(1);
    expect(kept.rows[0].t).not.toContain(MARKER);
  });
});

/** Seeds `n` notes of the order as the owner of the database. */
const seed = (orderId: string, author: string, n: number) =>
  env.q(
    `insert into core.order_notes (order_id, author_id, body, created_at)
     select $1, $2, 'note ' || g, now() from generate_series(1, $3::int) g`,
    [orderId, author, n],
  );

describe("ZB7 the cap of notes per order", () => {
  it("ZB7 100 notes, then 409 tooManyNotes; another order still takes one", async () => {
    const o = await order();
    const other = await order();
    const s = await named("logistics");
    await seed(o.order, s.id, 99);
    expect((await add(s, o.order, "la centième")).status).toBe(201);
    expect(problem(await add(s, o.order, "de trop"))).toEqual([
      409,
      "STATE_CONFLICT",
      [{ name: "note", reason: "tooManyNotes" }],
    ]);
    expect(await rows(o.order)).toHaveLength(100);
    expect((await add(s, other.order, "ailleurs")).status).toBe(201);
  });

  it("ZB7 two adds at 99 at once: the second waits for the first, then is refused", async () => {
    const o = await order();
    const s = await named("admin");
    await seed(o.order, s.id, 99);
    const open = async () => {
      const c = new pg.Client({ connectionString: env.testDb.url("fastgo_app") });
      await c.connect();
      await c.query("begin");
      await c.query(
        "select set_config('app.user_id', $1, true), set_config('app.role', 'admin', true)",
        [s.id],
      );
      return c;
    };
    const run = (c: pg.Client) =>
      c.query("select core.add_order_note($1, 'x', now(), 100) as r", [o.order]);
    const a = await open();
    const b = await open();
    try {
      expect((await run(a)).rows[0].r).toHaveProperty("id");
      const pid = (await b.query("select pg_backend_pid() as p")).rows[0].p as number;
      let done = false;
      const second = run(b).finally(() => (done = true));
      // until the second is seen waiting for a lock (or has wrongly answered already): no timing
      const waiting = async () =>
        (await env.q("select 1 from pg_locks where pid = $1 and not granted", [pid])).rowCount;
      while (!done && !(await waiting())) await new Promise((r) => setImmediate(r));
      expect(done).toBe(false);
      await a.query("commit");
      expect((await second).rows[0].r).toEqual({ refused: "tooManyNotes" });
      await b.query("commit");
    } finally {
      await a.end();
      await b.end();
    }
    expect(await rows(o.order)).toHaveLength(100);
  });
});

/** An individual's order and a merchant's, each with a delivery under way, and their owner's session. */
async function sides() {
  const individual = await order();
  const by = (await env.one("select created_by from core.orders where id = $1", [individual.order]))
    .created_by as string;
  const merchant = await order({ merchant: true });
  const company = (
    await env.one("select owner_company_id from core.orders where id = $1", [merchant.order])
  ).owner_company_id as string;
  const member = await account(env.testDb, "merchant");
  await env.q(
    "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
    [company, member],
  );
  await env.q("update core.accounts set password_hash = 'x' where id = $1", [member]);
  // the partner API shows an order whose creator is a member of the company
  const creator = (
    await env.one("select created_by from core.orders where id = $1", [merchant.order])
  ).created_by as string;
  await env.q("update core.accounts set kind = 'merchant', role = 'merchant' where id = $1", [
    creator,
  ]);
  await env.q(
    "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'user')",
    [company, creator],
  );
  for (const x of [individual, merchant])
    expect((await env.accept(x.d, x.mission)).statusCode).toBe(200);
  // a parcel still to collect: the merchant's own labels print those only
  await env.q("update core.parcels set status = 'to_collect' where order_id = $1", [
    merchant.order,
  ]);
  return {
    company,
    individual: { ...individual, owner: await env.session(by) },
    merchant: { ...merchant, owner: await env.session(member) },
  };
}
type Side = Awaited<ReturnType<typeof sides>>["individual"];

const link = async (orderId: string) => {
  const token = randomBytes(16).toString("base64url");
  await env.q(
    `insert into core.recipient_links (order_id, token_hash, locale, expires_at) values ($1, $2, 'fr', now() + interval '1 day')`,
    [orderId, createHash("sha256").update(token).digest("hex")],
  );
  return token;
};

/** Every read the owner, the recipient and the driver have of an order, as `name → [status, body]`. */
async function outsideReads(x: Side, merchant: boolean, token: string, apiKey?: string) {
  const id = x.order;
  const number = (await env.one("select tracking_number from core.orders where id = $1", [id]))
    .tracking_number as string;
  const owner: [string, number?][] = [
    [`/v1/orders/${id}`, 200],
    ["/v1/orders", 200],
    [`/v1/orders/${id}/copy`, 200],
    [`/v1/orders/${id}/proofs`, 200],
    [`/v1/orders/${id}/chat`, 200],
    [`/v1/orders/${id}/driver`, 200],
    [`/v1/orders/${id}/rating`, 200],
    [`/v1/orders/${id}/cash-receipts`, 200],
    [`/v1/orders/${id}/slip`, 200],
    ["/v1/recurring-orders", 200],
    ["/v1/me", 200],
    ...(merchant
      ? ([
          [`/v1/parcel-labels?order_id=${id}`, 200],
          ["/v1/me/company", 200],
          ["/v1/me/merchant-dashboard", 200],
          ["/v1/me/returns-analysis?from=2026-12-01&to=2026-12-31", 200],
          ["/v1/me/test-orders", 200],
          ["/v1/me/webhooks", 200],
        ] as [string, number][])
      : ([["/v1/me/balance", 200]] as [string, number][])),
  ];
  const out: Record<string, { status: number; type: string; raw: Buffer }> = {};
  const get = async (name: string, url: string, o: Parameters<typeof call>[2], status?: number) => {
    const r = await call("GET", url, o);
    if (status) expect(r.status, `${name}: ${r.text.slice(0, 300)}`).toBe(status);
    out[name] = { status: r.status, type: r.type, raw: r.raw };
  };
  for (const [url, status] of owner) await get(url, url, { s: x.owner }, status);
  await get("tracking", `/v1/tracking/${number}`, {}, 200);
  await get("recipient link", `/v1/recipient-links/${token}`, {}, 200);
  await get("recipient driver", `/v1/recipient-links/${token}/driver`, {}, 200);
  for (const url of [
    "/v1/missions",
    `/v1/missions/${x.mission}/chat`,
    "/v1/driver/history",
    "/v1/driver/planning",
    "/v1/driver/vehicle",
    "/v1/driver/duty",
  ])
    await get(`driver ${url}`, url, { bearer: x.d.bearer }, 200);
  if (apiKey) {
    await get("partner order", `/v1/partner/orders/${id}`, { bearer: apiKey }, 200);
    await get("partner orders", "/v1/partner/orders", { bearer: apiKey }, 200);
  }
  return out;
}

/** A read's body without what changes by itself: the reading time, and the salted offline check of a mission. PDFs stay whole. */
const same = (r: { type: string; raw: Buffer }) =>
  r.type.includes("json")
    ? r.raw
        .toString("utf8")
        .replace(/"(generated_at|server_time|salt|fingerprint|valid_until)":"[^"]*"/g, "")
    : r.raw.toString("base64");

/** The rows of every table of the two schemas, and the version of the order's row. */
async function footprint(orderId: string) {
  const tables = (
    await env.q(
      `select format('%I.%I', schemaname, tablename) as t from pg_tables where schemaname in ('core', 'gestion') order by 1`,
    )
  ).rows.map((r) => r.t as string);
  const counts: Record<string, number> = {};
  for (const t of tables)
    counts[t] = (await env.q(`select count(*)::int as n from ${t}`)).rows[0].n;
  const version = (
    await env.one("select xmin::text as v from core.orders where id = $1", [orderId])
  ).v;
  return { counts, version };
}

describe("ZB7 a note never leaves the staff side", () => {
  it("ZB7 no read of the owner, the recipient, the driver or the partner API changes with a note; the staff's order reads do not carry it; adding one writes nothing else", async () => {
    const both = await sides();
    await approveContract(
      env.testDb,
      (
        await env.one("select company_id from core.company_members where account_id = $1", [
          both.merchant.owner.id,
        ])
      ).company_id as string,
    );
    const made = await call("POST", "/v1/me/api-keys", {
      s: both.merchant.owner,
      body: { name: "Cle", mode: "live" },
    });
    expect(made.status, made.text).toBe(201);
    const apiKey = json(made).secret as string;
    const hook = await call("POST", "/v1/me/webhooks", {
      s: both.merchant.owner,
      body: { url: "https://boutique.example/gofast", mode: "live" },
    });
    expect(hook.status, hook.text).toBe(201);
    const staff = await named("operations", `${MARKER} Auteur`);
    const staffReads = async (id: string) => [
      (await call("GET", `/v1/orders/${id}`, { s: staff })).text,
      (await call("GET", "/v1/orders", { s: staff })).text,
    ];

    for (const [x, merchant] of [
      [both.individual, false],
      [both.merchant, true],
    ] as const) {
      const token = await link(x.order);
      const key = merchant ? apiKey : undefined;
      // twice before the note: what a read itself writes (a first view) is then behind us
      await outsideReads(x, merchant, token, key);
      const before = await outsideReads(x, merchant, token, key);
      const staffBefore = await staffReads(x.order);

      const was = await footprint(x.order);
      expect((await add(staff, x.order, `${MARKER} client difficile`)).status).toBe(201);
      const now = await footprint(x.order);
      expect(now.version).toBe(was.version);
      const changed = Object.keys(now.counts).filter((t) => now.counts[t] !== was.counts[t]);
      expect(changed.sort()).toEqual(["core.idempotency_keys", "core.order_notes"]);
      expect((await read(staff, x.order)).text).toContain(MARKER);
      expect((await read(x.owner, x.order)).status).toBe(403);
      expect((await add(x.owner, x.order, "moi")).status).toBe(403);

      const after = await outsideReads(x, merchant, token, key);
      for (const [name, a] of Object.entries(after)) {
        const text = a.raw.toString("utf8");
        expect(text, name).not.toContain(MARKER);
        if (a.type.includes("json")) expect(text, name).not.toMatch(NOTE_DATA);
        // the PDFs (their text is glyph numbers) and everything else: the very same answer as with no note
        expect(a.status, name).toBe(before[name]!.status);
        expect(same(a), `${name} changed with a note`).toBe(same(before[name]!));
      }
      expect(await staffReads(x.order)).toEqual(staffBefore);
    }
  });

  it("ZB7 only the three functions of the notes name the table; no view does; no login has a right on it", async () => {
    const functions = (
      await env.q(
        `select n.nspname || '.' || p.proname as f from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname in ('core', 'gestion') and (p.prosrc ilike '%order_notes%' or pg_get_function_sqlbody(p.oid) ilike '%order_notes%')
          order by 1`,
      )
    ).rows.map((r) => r.f);
    expect(functions).toEqual([
      "core.add_order_note",
      "core.erase_order_notes",
      "core.order_note_list",
    ]);
    const views = await env.q(
      `select schemaname, viewname from pg_views where definition ilike '%order_notes%'
       union all select schemaname, matviewname from pg_matviews where definition ilike '%order_notes%'`,
    );
    expect(views.rows).toEqual([]);
    // the migrator owns the tables; every other login is asked
    const logins = (
      await env.q(
        `select r.rolname,
                has_table_privilege(r.oid, 'core.order_notes', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') as t,
                has_any_column_privilege(r.oid, 'core.order_notes', 'SELECT, INSERT, UPDATE, REFERENCES') as c
           from pg_roles r where r.rolcanlogin and not r.rolsuper and r.rolname <> 'fastgo_migrator' order by 1`,
      )
    ).rows;
    expect(logins.map((l) => l.rolname)).toEqual(
      expect.arrayContaining(["fastgo_app", "fastgo_readonly", "fastgo_worker"]),
    );
    expect(logins.filter((l) => l.t || l.c)).toEqual([]);
  });
});

describe("ZB7 R105 the notes of a closed account", () => {
  it("ZB7 closing the account erases the notes of the person's own orders, not those of a company's order", async () => {
    const both = await sides();
    const staff = await named("agent");
    for (const x of [both.individual, both.merchant])
      expect((await add(staff, x.order, "à effacer ou non")).status).toBe(201);
    const close = (user: string, role: string, company?: string) =>
      asApp(env.testDb, { user, role, company }, "select core.close_account() as r");
    // a member of the company leaves; another admin stays
    const colleague = await account(env.testDb, "merchant");
    await env.q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
      [both.company, colleague],
    );
    await env.q("update core.accounts set password_hash = 'x' where id = $1", [colleague]);
    await env.q("update core.orders set status = 'canceled' where id = $1", [both.merchant.order]);
    expect((await close(both.merchant.owner.id, "merchant", both.company))[0]!.r).toBe("closed");
    expect(await rows(both.merchant.order)).toHaveLength(1);

    await env.q("update core.orders set status = 'canceled' where id = $1", [
      both.individual.order,
    ]);
    expect((await close(both.individual.owner.id, "individual"))[0]!.r).toBe("closed");
    expect(await rows(both.individual.order)).toEqual([]);
    expect(await rows(both.merchant.order)).toHaveLength(1);

    // Nothing is written after the erasure: no right could remove it. The company is still there.
    const late = await add(staff, both.individual.order, "trop tard");
    expect(problem(late)).toEqual([
      409,
      "STATE_CONFLICT",
      [{ name: "note", reason: "accountClosed" }],
    ]);
    expect(await rows(both.individual.order)).toEqual([]);
    expect((await add(staff, both.merchant.order, "la société reste")).status).toBe(201);
  });

  it("ZB7 R105 a note that waits for the close of the account is refused once it is closed", async () => {
    const { individual } = await sides();
    const staff = await named("agent");
    await env.q("update core.orders set status = 'canceled' where id = $1", [individual.order]);
    const open = async (user: string, role: string) => {
      const c = new pg.Client({ connectionString: env.testDb.url("fastgo_app") });
      await c.connect();
      await c.query("begin");
      await c.query(
        "select set_config('app.user_id', $1, true), set_config('app.role', $2, true)",
        [user, role],
      );
      return c;
    };
    const closing = await open(individual.owner.id, "individual");
    const adding = await open(staff.id, "agent");
    try {
      expect((await closing.query("select core.close_account() as r")).rows[0].r).toBe("closed");
      const pid = (await adding.query("select pg_backend_pid() as p")).rows[0].p as number;
      let done = false;
      const note = adding
        .query("select core.add_order_note($1, 'x', now(), 100) as r", [individual.order])
        .finally(() => (done = true));
      const waiting = async () =>
        (await env.q("select 1 from pg_locks where pid = $1 and not granted", [pid])).rowCount;
      while (!done && !(await waiting())) await new Promise((r) => setImmediate(r));
      expect(done).toBe(false);
      await closing.query("commit");
      expect((await note).rows[0].r).toEqual({ refused: "accountClosed" });
      await adding.query("commit");
    } finally {
      await closing.end();
      await adding.end();
    }
    expect(await rows(individual.order)).toEqual([]);
  });
});

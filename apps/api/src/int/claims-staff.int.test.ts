import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import addFormatsModule from "ajv-formats";
import { Ajv2020 } from "ajv/dist/2020.js";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { CLAIM_REPLY_DELAY_HOURS } from "@fastgo/domain";
import { parse } from "yaml";
import { alertsOptions } from "../alerts/wiring.ts";
import { runStaffAlerts } from "../alerts/staff-alerts.ts";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { claimsOptions } from "../claims/wiring.ts";
import { MemoryFileStore } from "../files/file-store.ts";
import { FakeScanner } from "../files/scan.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { bundledSpecPath } from "../http/spec.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// BO-12, R804, DR21, T30: the claims as staff handle them, over HTTP on a real database. Fake names and phones.

const ORIGIN = "https://gofast.example";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let db: Db;
let workerDb: Db;
let app: NestFastifyApplication;
// RV-08: the claim services read this clock.
const clock = { now: Date.now() + HOUR };
const at = (ms = clock.now) => new Date(ms).toISOString();
/** R801: the Tunis day (UTC+1, no summer time) of this file's clock, for a damage or a loss found just now. */
const today = () => at(clock.now + HOUR).slice(0, 10);

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const one = async (text: string, values: unknown[] = []) => (await q(text, values)).rows[0] as Json;

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  db = new Db(testDb.url("fastgo_app"), 6);
  workerDb = new Db(testDb.url("fastgo_worker"), 2);
  const deps = { db, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 7) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(
    auth,
    claimsOptions({
      db,
      redis,
      now: () => new Date(clock.now),
      attachments: { files: new MemoryFileStore(), scanner: new FakeScanner() },
    }),
    alertsOptions({ db, now: () => new Date(clock.now) }),
  );
  app = await createApp(
    { trustProxy: false },
    {
      ...auth,
      controllers: merged.controllers,
      providers: merged.providers,
      idempotency: new DbIdempotencyStore(db),
    },
  );
}, 240_000);
afterAll(async () => {
  await app?.close();
  redis?.disconnect();
  await db?.close().catch(() => undefined);
  await workerDb?.close().catch(() => undefined);
  await stopRedis?.();
  await testDb?.stop();
});

type Res = { statusCode: number; json: () => any }; // eslint-disable-line @typescript-eslint/no-explicit-any
type Who = { id: string; cookie: string; name: string; phone: string; company: string | null };
type Method = "GET" | "POST" | "PATCH";
const call = (method: Method, url: string, who?: Who, body?: object, key?: string) =>
  app.inject({
    method,
    url,
    remoteAddress: "127.0.0.1",
    payload: body,
    headers: {
      origin: ORIGIN,
      ...(who ? { cookie: `session=${who.cookie}` } : {}),
      ...(key ? { "idempotency-key": key } : {}),
    },
  }) as unknown as Promise<Res>;
const errorOf = (r: Res) => [r.statusCode, r.json().error?.code, r.json().error?.fields];
const field = (name: string, reason: string) => [{ name, reason }];

let seq = 0;
async function account(role: string): Promise<Who> {
  seq += 1;
  const kind = role === "individual" ? "customer" : role === "merchant" ? "merchant" : "staff";
  const name = `Personne ${role} ${seq}`;
  const phone = `+2162070${String(1000 + seq)}`;
  const { id } = await one(
    "insert into core.accounts (kind, role, full_name, phone_e164) values ($1, $2, $3, $4) returning id",
    [kind, role, name, phone],
  );
  let company: string | null = null;
  if (role === "merchant") {
    company = (
      await one("insert into core.companies (legal_name) values ($1) returning id", [
        `Société ${seq}`,
      ])
    ).id as string;
    await q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
      [company, id],
    );
  }
  const { v } = await one(
    "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
    [id],
  );
  // a driver's session holds its device
  const driver =
    role === "driver"
      ? {
          deviceId: (
            await one(
              "insert into core.driver_devices (driver_id, device_hash, pin_hash) values ($1, $2, 'x') returning id",
              [id, randomUUID().replace(/-/g, "").padEnd(43, "A")],
            )
          ).id as string,
          bearer: false,
        }
      : undefined;
  const cookie = await new SessionStore(redis).create(
    id as string,
    kind === "staff",
    v as string,
    driver,
  );
  return { id: id as string, cookie, name, phone, company };
}

async function order(who: Who, opts: { value?: number; createdBy?: string } = {}) {
  seq += 1;
  const code = `FG-S${String(seq).padStart(3, "0")}-0000`;
  const owner = who.company ? [null, who.company] : [who.id, null];
  const addr = async () =>
    (
      await one(
        "insert into core.addresses (owner_account_id, owner_company_id, line, archived_at) values ($1, $2, 'Rue Test', now()) returning id",
        owner,
      )
    ).id as string;
  const pickup = await addr();
  const rec = (
    await one(
      `insert into core.recipients (owner_account_id, owner_company_id, name, phone_e164, address_id, archived_at)
       values ($1, $2, 'Destinataire Test', '+21620000077', $3, now()) returning id`,
      [...owner, await addr()],
    )
  ).id as string;
  const { id } = await one(
    `insert into core.orders (tracking_number, owner_account_id, owner_company_id, created_by, service, payment_mode, freight_payer,
                              total_millimes, declared_value_millimes, pickup_address_id, recipient_id, status)
     values ($1, $2, $3, $4, 'standard', 'cashPickup', 'sender', 5000, $5, $6, $7, 'delivered') returning id`,
    [code, ...owner, opts.createdBy ?? who.id, opts.value ?? null, pickup, rec],
  );
  return { code, id: id as string };
}

const spec = parse(readFileSync(bundledSpecPath(), "utf8")) as Json;
const ajv = new Ajv2020({ strict: false, validateSchema: false });
(addFormatsModule as unknown as (a: Ajv2020) => void)(ajv);
/** The body against the contract's schema (RV-12): it can fail. */
const matches = (path: string, method: string, res: Res) => {
  const { schema } = spec.paths[path][method].responses[res.statusCode].content["application/json"];
  const validate = ajv.compile({ ...schema, components: spec.components });
  expect(validate(res.json()) ? true : JSON.stringify(validate.errors)).toBe(true);
};

const open = async (who: Who, code: string, message = "Le colis est arrivé abîmé.") => {
  const r = await call(
    "POST",
    "/v1/tickets",
    who,
    { order_code: code, category: "damage", found_on: today(), message },
    randomUUID(),
  );
  expect(r.statusCode, JSON.stringify(r.json())).toBe(201);
  return r.json().ref as string;
};
const say = (who: Who, ref: string, message: string, flags: object = {}) =>
  call("POST", `/v1/tickets/${ref}/messages`, who, { message, ...flags }, randomUUID());
const patch = (who: Who, ref: string, body: object) =>
  call("PATCH", `/v1/tickets/${ref}`, who, body);
const staffView = async (who: Who, ref: string): Promise<Json> => {
  const r = await call("GET", `/v1/tickets/${ref}/staff-view`, who);
  expect(r.statusCode, JSON.stringify(r.json())).toBe(200);
  matches("/v1/tickets/{id}/staff-view", "get", r);
  return r.json();
};
const queue = async (who: Who, query = ""): Promise<Json> => {
  const r = await call("GET", `/v1/tickets/queue${query}`, who);
  expect(r.statusCode, JSON.stringify(r.json())).toBe(200);
  matches("/v1/tickets/queue", "get", r);
  return r.json();
};
const audits = async (entityId: string) =>
  (
    await q(
      "select action, actor_id, actor_role, details from gestion.audit_events where entity_id = $1 order by at",
      [entityId],
    )
  ).rows as Json[];
/** A contact request, as the public form leaves it (the superuser stands in). */
async function contactRequest(): Promise<string> {
  const { id, ref } = await one(
    "insert into core.tickets (category, created_at, updated_at) values ('contact', $1, $1) returning id, ref",
    [at()],
  );
  await q(
    `insert into core.ticket_contacts (ticket_id, request_type, name, phone_e164, email)
     values ($1, 'question', 'Visiteur Test', '+21620000088', 'visiteur@example.tn')`,
    [id],
  );
  await q(
    "insert into core.ticket_messages (ticket_id, body, author_kind, created_at) values ($1, 'Une question', 'contact', $2)",
    [id, at()],
  );
  return ref as string;
}

describe("T30 BO-12 R804: the life of a claim", () => {
  it("T30 BO-12 R804: a claim goes from its opening to the archive and the customer never sees an internal note", async () => {
    const me = await account("individual");
    const agent = await account("agent");
    const sc = await account("customer_service");
    const { code } = await order(me);
    const ref = await open(me, code);

    const NOTE = "NOTE INTERNE SECRETE";
    const seen = async () => {
      const detail = await call("GET", `/v1/tickets/${ref}`, me);
      const list = await call("GET", "/v1/tickets", me);
      expect([detail.statusCode, list.statusCode]).toEqual([200, 200]);
      matches("/v1/tickets/{id}", "get", detail);
      const text = JSON.stringify([detail.json(), list.json()]);
      for (const secret of [NOTE, agent.name, sc.name, agent.id, "priority", "assignee"])
        expect(text).not.toContain(secret);
      return detail.json() as Json;
    };
    const step = () => (clock.now += 60_000);
    const state = async (want: string) => expect((await seen()).state).toBe(want);
    const updated = async () => (await seen()).updated_at as string;

    await state("open");
    const opening = await updated();

    step();
    expect((await patch(agent, ref, { assignee_id: agent.id })).statusCode).toBe(200);
    expect((await patch(agent, ref, { priority: "critical" })).statusCode).toBe(200);
    step();
    expect((await say(agent, ref, NOTE, { internal: true })).statusCode).toBe(201);
    // T30: neither the assignee, the priority nor a note moves what the customer sees.
    expect(await updated()).toBe(opening);

    step();
    const asked = await say(agent, ref, "Pouvez-vous envoyer une photo ?", { awaits_client: true });
    expect([asked.statusCode, asked.json().author]).toEqual([201, "staff"]);
    matches("/v1/tickets/{id}/messages", "post", asked);
    await state("to_complete");
    expect(await updated()).toBe(at());

    step();
    expect((await say(me, ref, "Voici la photo.")).statusCode).toBe(201);
    await state("open");
    step();
    expect((await say(sc, ref, "Nous remboursons.")).statusCode).toBe(201);
    await state("open");

    step();
    const firstClosed = clock.now;
    expect((await patch(sc, ref, { state: "resolved" })).json().state).toBe("resolved");
    await state("resolved");
    const until = at(firstClosed + 30 * DAY);
    expect((await seen()).reopenable_until).toBe(until);
    expect((await staffView(sc, ref)).reopenable_until).toBe(until);
    expect(errorOf(await say(agent, ref, "x"))).toEqual([
      409,
      "STATE_CONFLICT",
      field("status", "resolved"),
    ]);
    // a note is still accepted on a resolved claim
    expect((await say(agent, ref, NOTE, { internal: true })).statusCode).toBe(201);
    await state("resolved");

    clock.now += 5 * DAY;
    const reopened = await patch(sc, ref, { state: "open" });
    expect([reopened.statusCode, reopened.json().state]).toEqual([200, "open"]);
    await state("open");
    clock.now += DAY;
    expect((await patch(sc, ref, { state: "resolved" })).statusCode).toBe(200);
    // the window still ends 30 days after the FIRST closing
    expect((await seen()).reopenable_until).toBe(until);

    clock.now = firstClosed + 30 * DAY;
    await state("archived");
    const view = await staffView(agent, ref);
    expect([view.state, view.can_act, view.reopenable_until]).toEqual(["archived", false, null]);
    expect(view.messages.map((m: Json) => [m.author, m.internal, m.author_name])).toEqual([
      ["client", false, me.name],
      ["staff", true, agent.name],
      ["staff", false, agent.name],
      ["client", false, me.name],
      ["staff", false, sc.name],
      ["staff", true, agent.name],
    ]);
    const before = await one("select * from core.tickets where ref = $1", [ref]);
    const archived = [409, "STATE_CONFLICT", field("status", "archived")];
    for (const r of [
      await say(me, ref, "x"),
      await say(sc, ref, "x"),
      await say(sc, ref, "x", { internal: true }),
      await patch(sc, ref, { state: "open" }),
      await patch(sc, ref, { priority: "critical" }),
      await call("POST", `/v1/tickets/${ref}/reopen`, me),
    ])
      expect(errorOf(r)).toEqual(archived);
    expect(await one("select * from core.tickets where ref = $1", [ref])).toEqual(before);
    await seen();
  });
});

describe("DR21: every role on every staff claim operation", () => {
  const READ = [
    "management",
    "operations",
    "agent",
    "logistics",
    "customer_service",
    "accountant",
    "admin",
  ];
  const HANDLE = ["operations", "agent", "customer_service", "admin"];
  const WRITE_TEMPLATES = ["operations", "customer_service", "admin"];
  const ALL = [...READ, "individual", "merchant", "cashier"];

  it("DR21: the roles of the contract get through, every other role 403, no session 401", async () => {
    const me = await account("individual");
    const { code } = await order(me);
    const ref = await open(me, code);
    const template = (
      await call(
        "POST",
        "/v1/ticket-templates",
        await account("admin"),
        { title: `DR21 ${randomUUID()}`, body_fr: "Bonjour" },
        randomUUID(),
      )
    ).json() as Json;
    const ops: [string, number, string[], (who?: Who) => Promise<Res>][] = [
      ["queue", 200, READ, (w) => call("GET", "/v1/tickets/queue", w)],
      ["view", 200, READ, (w) => call("GET", `/v1/tickets/${ref}/staff-view`, w)],
      ["assignees", 200, HANDLE, (w) => call("GET", "/v1/tickets/assignees", w)],
      ["update", 200, HANDLE, (w) => patch(w!, ref, { priority: "high" })],
      ["templates", 200, HANDLE, (w) => call("GET", "/v1/ticket-templates", w)],
      [
        "createTemplate",
        201,
        WRITE_TEMPLATES,
        (w) =>
          call(
            "POST",
            "/v1/ticket-templates",
            w,
            { title: `T ${randomUUID()}`, body_fr: "Bonjour" },
            randomUUID(),
          ),
      ],
      [
        "updateTemplate",
        200,
        WRITE_TEMPLATES,
        (w) => call("PATCH", `/v1/ticket-templates/${template.id}`, w, { active: false }),
      ],
      [
        "createTicket",
        201,
        [...HANDLE, "individual"],
        (w) =>
          call(
            "POST",
            "/v1/tickets",
            w,
            { order_code: code, category: "delay", message: "x" },
            randomUUID(),
          ),
      ],
      ["createMessage", 201, [...HANDLE, "individual"], (w) => say(w!, ref, "x")],
    ];
    for (const role of ALL) {
      const who = role === "individual" ? me : await account(role);
      for (const [name, ok, allowed, run] of ops) {
        // a merchant may write on claims, but this one is not theirs
        const want = allowed.includes(role)
          ? ok
          : role === "merchant" && name === "createTicket"
            ? 422
            : role === "merchant" && name === "createMessage"
              ? 404
              : 403;
        // an agent's own scope is tested apart: the claim is nobody's here
        expect([role, name, (await run(who)).statusCode]).toEqual([role, name, want]);
      }
    }
    for (const [name, , , run] of ops.filter(([n]) => n !== "update" && n !== "createMessage"))
      expect([name, (await run()).statusCode]).toEqual([name, 401]);
    expect(
      (await call("PATCH", `/v1/tickets/${ref}`, undefined, { priority: "high" })).statusCode,
    ).toBe(401);
    expect(
      (await call("POST", `/v1/tickets/${ref}/messages`, undefined, { message: "x" }, randomUUID()))
        .statusCode,
    ).toBe(401);
  });

  it("DR21: an agent works on their own or an unassigned claim and takes it only for themself", async () => {
    const me = await account("individual");
    const [a, b, ops] = [
      await account("agent"),
      await account("agent"),
      await account("operations"),
    ];
    const ref = await open(me, (await order(me)).code);
    expect((await staffView(a, ref)).can_act).toBe(true);
    expect((await patch(a, ref, { assignee_id: b.id })).statusCode).toBe(403);
    // an id in capitals is the same account
    const taken = await patch(a, ref, { assignee_id: a.id.toUpperCase() });
    expect([taken.statusCode, taken.json().assignee]).toEqual([200, { id: a.id, name: a.name }]);
    expect((await staffView(b, ref)).can_act).toBe(false);
    expect((await patch(b, ref, { priority: "high" })).statusCode).toBe(403);
    expect((await patch(b, ref, { assignee_id: b.id })).statusCode).toBe(403);
    expect((await say(b, ref, "x")).statusCode).toBe(403);
    expect((await say(b, ref, "x", { internal: true })).statusCode).toBe(403);
    expect((await patch(a, ref, { assignee_id: null })).json().assignee).toBeNull();
    expect((await patch(ops, ref, { assignee_id: b.id })).json().assignee.id).toBe(b.id);
    expect((await patch(a, ref, { priority: "high" })).statusCode).toBe(403);
  });

  it("BO-12: two agents taking the same claim at once: one gets it, the other 403", async () => {
    const me = await account("individual");
    const [a, b] = [await account("agent"), await account("agent")];
    const code = (await order(me)).code;
    for (let i = 0; i < 5; i += 1) {
      const ref = await open(me, code);
      const [ra, rb] = await Promise.all([
        patch(a, ref, { assignee_id: a.id }),
        patch(b, ref, { assignee_id: b.id }),
      ]);
      expect([ra.statusCode, rb.statusCode].sort()).toEqual([200, 403]);
      expect(await audits(ref)).toHaveLength(1);
    }
  });
});

describe("BO-12 R804: the writes and their refusals", () => {
  it("R804: answer_due_at is 48 h from the start of the wait", async () => {
    const me = await account("individual");
    const sc = await account("customer_service");
    const ref = await open(me, (await order(me)).code);
    const due = async () => (await staffView(sc, ref)).answer_due_at as string | null;
    const first = at(clock.now + 48 * HOUR);
    expect(await due()).toBe(first);
    clock.now += HOUR;
    await say(me, ref, "Toujours rien.");
    expect(await due()).toBe(first);
    await say(sc, ref, "note", { internal: true });
    expect(await due()).toBe(first);
    await say(sc, ref, "Réponse.");
    expect(await due()).toBeNull();
    clock.now += HOUR;
    await say(me, ref, "Encore une question.");
    expect(await due()).toBe(at(clock.now + 48 * HOUR));
    await patch(sc, ref, { state: "resolved" });
    expect(await due()).toBeNull();
    clock.now += HOUR;
    await patch(sc, ref, { state: "open" });
    expect(await due()).toBe(at(clock.now + 48 * HOUR));
    clock.now += HOUR;
    await patch(sc, ref, { state: "resolved" });
    await call("POST", `/v1/tickets/${ref}/reopen`, me);
    expect(await due()).toBe(at(clock.now + 48 * HOUR));
  });

  it("RV-19: the definers read the stored role: a session that says admin for someone else is refused (42501), nothing written", async () => {
    const me = await account("individual");
    const manager = await account("management");
    const ref = await open(me, (await order(me)).code);
    const { code } = await order(me);
    const template = (
      await one(
        "insert into gestion.ticket_templates (title, body_fr, created_at, updated_at) values ('Titre RV-19', 'Texte', now(), now()) returning id",
      )
    ).id as string;
    const now = at();
    const reads = [
      sql`select core.claim_queue('open', null, null, ${now}::timestamptz, null, 10, ${now}::timestamptz, null)`,
      sql`select core.claim_staff_view(${ref}, ${now}::timestamptz)`,
    ];
    const rest = [
      sql`select core.claim_assignees()`,
      sql`select core.create_claim_staff(${code}, 'damage', 'Texte', ${now}::timestamptz)`,
      sql`select core.reply_claim_staff(${ref}, 'Texte', true, false, ${now}::timestamptz)`,
      sql`select core.update_claim_staff(${ref}, '{"priority":"high"}'::jsonb, ${now}::timestamptz)`,
      sql`select core.ticket_templates()`,
      sql`select core.create_ticket_template('Autre', 'Texte', null, null, ${now}::timestamptz)`,
      sql`select core.update_ticket_template(${template}::uuid, '{"active":false}'::jsonb, ${now}::timestamptz)`,
    ];
    const state = async () =>
      one(
        `select (select count(*) from core.tickets) as t, (select count(*) from core.ticket_messages) as m,
                (select json_agg(k order by k.id) from gestion.ticket_templates k)::text as k,
                (select priority from core.tickets where ref = $1) as p, (select count(*) from gestion.audit_events) as a`,
        [ref],
      );
    const before = await state();
    const code42501 = (id: string, query: ReturnType<typeof sql>) =>
      db
        .withActor({ userId: id, accountId: id, role: "admin" }, (tx) => tx.execute(query))
        .then(
          () => "ok",
          (e: { code?: string; cause?: { code?: string } }) => e.cause?.code ?? e.code,
        );
    for (const query of [...reads, ...rest]) expect(await code42501(me.id, query)).toBe("42501");
    for (const query of rest) expect(await code42501(manager.id, query)).toBe("42501");
    for (const query of reads) expect(await code42501(manager.id, query)).toBe("ok");
    expect(await state()).toEqual(before);
  });

  it("R202: a replayed POST of staff answers the same and writes once; other content is KEY_REUSED", async () => {
    const sc = await account("customer_service");
    const { code } = await order(await account("individual"));
    const key = randomUUID();
    const body = { order_code: code, category: "loss", found_on: today(), message: "Colis perdu" };
    const first = await call("POST", "/v1/tickets", sc, body, key);
    const again = await call("POST", "/v1/tickets", sc, body, key);
    expect([first.statusCode, again.statusCode]).toEqual([201, 201]);
    expect(again.json()).toEqual(first.json());
    const url = `/v1/tickets/${first.json().ref}/messages`;
    const noteKey = randomUUID();
    // #567: half an emoji cannot be kept in the answer of a retry (`jsonb`): refused, not saved twice.
    const half = await call("POST", url, sc, { message: "a\ud83d" }, randomUUID());
    expect([half.statusCode, half.json().error.fields]).toEqual([
      400,
      [{ name: "message", reason: "invalid" }],
    ]);
    const note = { message: "Vérifier la photo", internal: true };
    const one1 = await call("POST", url, sc, note, noteKey);
    expect((await call("POST", url, sc, note, noteKey)).json()).toEqual(one1.json());
    expect(
      errorOf(await call("POST", url, sc, { ...note, internal: false }, noteKey)).slice(0, 2),
    ).toEqual([409, "KEY_REUSED"]);
    expect((await staffView(sc, first.json().ref)).messages).toHaveLength(2);
  });

  it("B3: an open claim staff opened on her order keeps the customer from closing her account; resolved, it does not", async () => {
    const me = await account("individual");
    const sc = await account("customer_service");
    const ref = await open(sc, (await order(me)).code);
    const close = () =>
      db
        .withActor({ userId: me.id, accountId: me.id, role: "individual" }, (tx) =>
          tx.execute(sql`select core.close_account() as r`),
        )
        .then((r) => r.rows[0]!.r);
    expect(await close()).toBe("openClaim");
    expect((await patch(sc, ref, { state: "resolved" })).statusCode).toBe(200);
    expect(await close()).toBe("closed");
  });

  it("R804: a second close on a clock a little behind the first is saved, never before the first closing", async () => {
    const me = await account("individual");
    const sc = await account("customer_service");
    const ref = await open(me, (await order(me)).code);
    // Later than the opening, else created_at alone would hold the second close.
    clock.now += 1000;
    expect((await patch(sc, ref, { state: "resolved" })).statusCode).toBe(200);
    expect((await patch(sc, ref, { state: "open" })).statusCode).toBe(200);
    clock.now -= 200;
    expect((await patch(sc, ref, { state: "resolved" })).statusCode).toBe(200);
    clock.now += 200;
    const t = await one("select closed_at, first_closed_at from core.tickets where ref = $1", [
      ref,
    ]);
    expect(t.closed_at).toEqual(t.first_closed_at);
  });

  it("BO-12: the refused writes change nothing", async () => {
    const me = await account("individual");
    const sc = await account("customer_service");
    const gone = await account("agent");
    await q(
      "update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null where id = $1",
      [gone.id],
    );
    const manager = await account("management");
    const ref = await open(me, (await order(me)).code);
    const before = await one("select * from core.tickets where ref = $1", [ref]);
    for (const id of [me.id, manager.id, gone.id, randomUUID()])
      expect(errorOf(await patch(sc, ref, { assignee_id: id }))).toEqual([
        422,
        "RULE_REFUSED",
        field("assignee_id", "assigneeInvalid"),
      ]);
    expect(errorOf(await patch(sc, ref, { category: "contact", priority: "high" }))).toEqual([
      422,
      "RULE_REFUSED",
      field("category", "contactCategory"),
    ]);
    expect(errorOf(await patch(sc, ref, { category: "refund" }))).toEqual([
      400,
      "VALIDATION_FAILED",
      field("category", "categoryInvalid"),
    ]);
    expect(errorOf(await say(sc, ref, "x", { internal: true, awaits_client: true }))).toEqual([
      400,
      "VALIDATION_FAILED",
      field("awaits_client", "invalid"),
    ]);
    expect(errorOf(await say(sc, ref, " "))).toEqual([
      400,
      "VALIDATION_FAILED",
      field("message", "minLength"),
    ]);
    for (const flags of [{ internal: false }, { awaits_client: false }])
      expect(errorOf(await say(me, ref, "x", flags))).toEqual([
        400,
        "VALIDATION_FAILED",
        field(Object.keys(flags)[0]!, "staffOnly"),
      ]);
    for (const r of [
      await call("GET", "/v1/tickets/T-999999/staff-view", sc),
      await patch(sc, "T-999999", { priority: "high" }),
      await say(sc, "T-999999", "x"),
    ])
      expect(errorOf(r)).toEqual([404, "NOT_FOUND", []]);
    expect(await one("select * from core.tickets where ref = $1", [ref])).toEqual(before);
    expect(await audits(ref)).toEqual([]);
  });

  it("R805 BO-12: a change is audited with before and after, a call that changes nothing writes nothing", async () => {
    const me = await account("individual");
    const sc = await account("customer_service");
    const ref = await open(me, (await order(me)).code);
    await patch(sc, ref, { priority: "high", category: "loss", assignee_id: sc.id });
    const same = { priority: "high", category: "loss", assignee_id: sc.id, state: "open" };
    const before = await one("select * from core.tickets where ref = $1", [ref]);
    clock.now += HOUR;
    expect((await patch(sc, ref, same)).statusCode).toBe(200);
    expect(await one("select * from core.tickets where ref = $1", [ref])).toEqual(before);
    expect(await audits(ref)).toEqual([
      {
        action: "claim.updated",
        actor_id: sc.id,
        actor_role: "customer_service",
        details: {
          before: { priority: "normal", category: "damage", assignee_id: null },
          after: { priority: "high", category: "loss", assignee_id: sc.id },
        },
      },
    ]);
  });

  it("BO-12 #420: a staff account that is disabled or changes role gives its unresolved claims back to the queue, audited", async () => {
    const boss = await account("operations");
    const cust = await account("individual");
    const { code } = await order(cust);
    const holder = async (role: string) => {
      const who = await account(role);
      const refs = [await open(cust, code), await open(cust, code)];
      for (const ref of refs)
        expect((await patch(boss, ref, { assignee_id: who.id })).statusCode).toBe(200);
      expect((await patch(boss, refs[1]!, { state: "resolved" })).statusCode).toBe(200);
      return { who, refs };
    };
    const assignee = async (ref: string) => (await staffView(boss, ref)).assignee?.id ?? null;
    const gone = await holder("agent");
    const moved = await holder("customer_service");
    const seen = (await staffView(boss, gone.refs[0]!)).updated_at;
    await q("update core.accounts set full_name = 'Nom Test' where id = $1", [gone.who.id]);
    expect(await assignee(gone.refs[0]!)).toBe(gone.who.id);
    await q(
      "update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null where id = $1",
      [gone.who.id],
    );
    await q("update core.accounts set role = 'logistics' where id = $1", [moved.who.id]);
    for (const { who, refs } of [gone, moved]) {
      expect(await assignee(refs[0]!)).toBeNull();
      expect(await assignee(refs[1]!)).toBe(who.id); // resolved: who handled it stays known
      expect((await audits(refs[0]!)).at(-1)).toMatchObject({
        action: "claim.updated",
        details: { before: { assignee_id: who.id }, after: { assignee_id: null } },
      });
    }
    expect((await staffView(boss, gone.refs[0]!)).updated_at).toBe(seen); // T30: the customer sees no change
    // Reopened later, by staff or by the customer: free again, so another agent can take it.
    expect((await patch(boss, gone.refs[1]!, { state: "open" })).statusCode).toBe(200);
    expect((await call("POST", `/v1/tickets/${moved.refs[1]!}/reopen`, cust)).statusCode).toBe(200);
    const other = await account("agent");
    for (const ref of [gone.refs[1]!, moved.refs[1]!]) {
      expect(await assignee(ref)).toBeNull();
      expect((await patch(other, ref, { assignee_id: other.id })).statusCode).toBe(200);
      await patch(boss, ref, { state: "resolved" });
    }
    // Out of the first page the tests below read.
    for (const { refs } of [gone, moved]) await patch(boss, refs[0]!, { state: "resolved" });
  });

  it("BO-12 #420: a claim given to someone who is being disabled at that moment is refused, never left with them", async () => {
    const boss = await account("operations");
    const cust = await account("individual");
    const { code } = await order(cust);
    const ref = await open(cust, code);
    const leaving = await account("agent");
    await q("begin");
    await q(
      "update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null where id = $1",
      [leaving.id],
    );
    const sent = patch(boss, ref, { assignee_id: leaving.id });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await q("commit");
    expect(errorOf(await sent)).toEqual([
      422,
      "RULE_REFUSED",
      field("assignee_id", "assigneeInvalid"),
    ]);
    expect((await staffView(boss, ref)).assignee).toBeNull();
    await patch(boss, ref, { state: "resolved" });
  });

  it("BO-12: the assignees are the active accounts of the roles that handle claims", async () => {
    const active = await account("admin");
    const closed = await account("admin");
    await q(
      "update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null where id = $1",
      [closed.id],
    );
    const r = await call("GET", "/v1/tickets/assignees", active);
    matches("/v1/tickets/assignees", "get", r);
    const ids = r.json().map((a: Json) => a.id);
    expect(ids).toContain(active.id);
    expect(ids).not.toContain(closed.id);
    expect(new Set(r.json().map((a: Json) => a.role))).toEqual(
      new Set(["admin", "agent", "customer_service", "operations"]),
    );
  });
});

describe("BO-12: claims opened by staff, contact requests and the order's facts", () => {
  it("a claim opened by staff shows the customer, never the staff member", async () => {
    const merchant = await account("merchant");
    const agent = await account("agent");
    // placed by phone by a staff member for the company: nobody to phone
    const byStaff = await open(agent, (await order(merchant, { createdBy: agent.id })).code);
    const view = await staffView(agent, byStaff);
    const company = (await one("select legal_name from core.companies where id = $1", [
      merchant.company,
    ])) as { legal_name: string };
    expect(view.customer).toEqual({ name: company.legal_name, phone: null, locale: "fr" });
    const placed = await open(agent, (await order(merchant)).code);
    expect((await staffView(agent, placed)).customer.phone).toBe(merchant.phone);
    const line = (await queue(agent)).items.find((i: Json) => i.ref === placed);
    expect(line.customer_name).toBe(company.legal_name);
    // the customer reads the staff's opening message, without a name
    const theirs = await call("GET", `/v1/tickets/${placed}`, merchant);
    expect(theirs.json().messages.map((m: Json) => m.author)).toEqual(["staff"]);
    expect(JSON.stringify(theirs.json())).not.toContain(agent.name);
    expect((await audits(placed)).map((a) => [a.action, a.actor_id])).toEqual([
      ["claim.opened", agent.id],
    ]);
    expect(
      errorOf(
        await call(
          "POST",
          "/v1/tickets",
          agent,
          { order_code: "FG-ZZZZ-ZZZZ", category: "delay", message: "x" },
          randomUUID(),
        ),
      ),
    ).toEqual([422, "RULE_REFUSED", field("order_code", "orderNotFound")]);
  });

  it("DR21: phone only for the roles that handle claims; declared value, delivery and driver of the order", async () => {
    const me = await account("individual");
    const driver = await account("driver");
    const ref = await open(me, (await order(me)).code);
    const none = await staffView(await account("admin"), ref);
    expect(none.order).toMatchObject({
      declared_value_millimes: null,
      delivered_at: null,
      driver_name: null,
      status: "delivered",
    });
    expect(none.customer.phone).toBe(me.phone);
    const o = await order(me, { value: 48_500 });
    const parcel = (
      await one(
        `insert into core.parcels (order_id, size, weight_declared_g, proof_level, position, barcode)
         values ($1, 'small', 800, 'codeOrPhotoWithPosition', 1, $2) returning id`,
        [o.id, `${o.code}-1`],
      )
    ).id as string;
    const delivered = "2026-12-01T10:00:00.000Z";
    await q(
      `insert into core.status_events (order_id, subject_type, subject_id, to_status, occurred_at)
       values ($1, 'parcel', $2, 'delivered', $3)`,
      [o.id, parcel, delivered],
    );
    await q(
      `insert into core.missions (order_id, kind, status, driver_id, accepted_at, finished_at)
       values ($1, 'delivery', 'finished', $2, now(), now())`,
      [o.id, driver.id],
    );
    const withFacts = await open(me, o.code);
    for (const role of ["management", "logistics", "accountant"]) {
      const view = await staffView(await account(role), withFacts);
      expect([view.customer.phone, view.can_act]).toEqual([null, false]);
      expect(view.order).toMatchObject({
        id: o.id,
        code: o.code,
        declared_value_millimes: 48_500,
        delivered_at: delivered,
        driver_name: driver.name,
      });
    }
  });

  it("DR21: a contact request is seen and counted by the four roles only, takes notes only and can be resolved", async () => {
    const sc = await account("customer_service");
    const manager = await account("management");
    const counted = [(await queue(sc)).counts.open, (await queue(manager)).counts.open];
    const ref = await contactRequest();
    expect((await queue(sc)).counts.open).toBe(counted[0]! + 1);
    expect((await queue(manager)).counts.open).toBe(counted[1]!);
    expect((await queue(sc, "?category=contact")).items.map((i: Json) => i.ref)).toContain(ref);
    expect((await queue(manager, "?category=contact")).items).toEqual([]);
    for (const role of ["management", "logistics", "accountant"])
      expect(
        errorOf(await call("GET", `/v1/tickets/${ref}/staff-view`, await account(role))),
      ).toEqual([404, "NOT_FOUND", []]);
    const view = await staffView(sc, ref);
    expect([view.customer, view.order, view.category]).toEqual([null, null, "contact"]);
    expect(view.contact).toMatchObject({ name: "Visiteur Test", has_file: false });
    expect(view.messages.map((m: Json) => [m.author, m.author_name])).toEqual([
      ["contact", "Visiteur Test"],
    ]);
    expect(errorOf(await say(sc, ref, "Bonjour"))).toEqual([
      422,
      "RULE_REFUSED",
      field("internal", "noClientChannel"),
    ]);
    expect((await say(sc, ref, "Rappelé.", { internal: true })).statusCode).toBe(201);
    expect((await patch(sc, ref, { category: "contact" })).statusCode).toBe(200);
    expect(errorOf(await patch(sc, ref, { category: "damage" }))).toEqual([
      422,
      "RULE_REFUSED",
      field("category", "contactCategory"),
    ]);
    expect((await patch(sc, ref, { state: "resolved" })).json().state).toBe("resolved");
  });
});

describe("BO-12: the queue", () => {
  it("BO-12 R804: views, counts, order and paging with no lost or repeated row", async () => {
    // As replica: the cascade reaches the credit notes, whose guard refuses any TRUNCATE (R602); there is none here.
    await q(
      "begin; set local session_replication_role = replica; truncate core.tickets cascade; commit",
    );
    const me = await account("individual");
    const agent = await account("agent");
    const { id: orderId } = await order(me);
    const ago = (hours: number) => at(clock.now - hours * HOUR);
    /** One claim set up directly: `waiting` hours ago (null: answered), or closed `closed` hours ago. */
    const claim = async (o: {
      priority?: string;
      waiting?: number | null;
      mine?: boolean;
      closed?: number;
    }) => {
      const { ref } = await one(
        `insert into core.tickets (order_id, opened_by, category, created_at, updated_at) values ($1, $2, 'delay', $3, $3) returning ref`,
        [orderId, me.id, ago(2000)],
      );
      await q("update core.tickets set priority = $2, assignee_id = $3 where ref = $1", [
        ref,
        o.priority ?? "normal",
        o.mine ? agent.id : null,
      ]);
      if (o.closed === undefined)
        await q("update core.tickets set waiting_since = $2 where ref = $1", [
          ref,
          o.waiting === null || o.waiting === undefined ? null : ago(o.waiting),
        ]);
      else
        await q("update core.tickets set status = 'resolved', closed_at = $2 where ref = $1", [
          ref,
          ago(o.closed),
        ]);
      return ref as string;
    };
    const answered1 = await claim({ mine: true });
    const normalLate = await claim({ waiting: 50 });
    const critical = await claim({ priority: "critical", waiting: 1, mine: true });
    const answered2 = await claim({});
    const soon = await claim({ waiting: 44 });
    const notYet = await claim({ waiting: 43, mine: true });
    const high = await claim({ priority: "high", waiting: 10 });
    const tie = await claim({ waiting: 43 });
    const [r1, r2, r3] = [
      await claim({ closed: 5 }),
      await claim({ closed: 1 }),
      await claim({ closed: 5, mine: true }),
    ];
    const [x1, x2, x3] = [
      await claim({ closed: 900 }),
      await claim({ closed: 800 }),
      await claim({ closed: 900 }),
    ];

    const views: Record<string, string[]> = {
      open: [critical, high, normalLate, soon, notYet, tie, answered1, answered2],
      mine: [critical, notYet, answered1],
      due_soon: [normalLate, soon],
      resolved: [r2, r3, r1],
      archived: [x2, x3, x1],
    };
    for (const [view, want] of Object.entries(views)) {
      const counts = { open: 8, mine: 3, due_soon: 2, resolved: 3 };
      const all = await queue(agent, `?view=${view}`);
      expect([view, all.items.map((i: Json) => i.ref), all.next_cursor]).toEqual([
        view,
        want,
        null,
      ]);
      expect(all.counts).toEqual(counts);
      for (const limit of [1, 2, 3]) {
        const got: string[] = [];
        let cursor: string | null = null;
        do {
          const page: Json = await queue(
            agent,
            `?view=${view}&limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`,
          );
          expect(page.items.length).toBeLessThanOrEqual(limit);
          expect(page.counts).toEqual(counts);
          got.push(...page.items.map((i: Json) => i.ref));
          cursor = page.next_cursor;
        } while (cursor && got.length <= want.length);
        expect([view, limit, got]).toEqual([view, limit, want]);
      }
    }
    expect((await queue(agent)).items[2]).toMatchObject({
      ref: normalLate,
      state: "open",
      answer_due_at: at(clock.now - 2 * HOUR),
      assignee: null,
    });
    expect((await queue(agent, "?view=archived")).items[0].state).toBe("archived");
    // filters leave the counts alone
    const filtered = await queue(agent, "?priority=high&category=delay");
    expect([filtered.items.map((i: Json) => i.ref), filtered.counts.open]).toEqual([[high], 8]);
    for (const query of ["?category=nothing", "?category=%00"])
      expect((await queue(agent, query)).items).toEqual([]);
    const other = (await queue(agent, "?limit=1")).next_cursor as string;
    for (const bad of [`?view=resolved&cursor=${other}`, "?cursor=nope"])
      expect(errorOf(await call("GET", `/v1/tickets/queue${bad}`, agent))).toEqual([
        400,
        "VALIDATION_FAILED",
        field("cursor", "invalid"),
      ]);
  });
});

describe("BO-10: the claims of one customer record", () => {
  it("BO-10 BO-12: customer_record_id keeps a private customer's or a company's claims, their counts and pages", async () => {
    const [agent, ops] = [await account("agent"), await account("operations")];
    const me = await account("individual");
    const other = await account("individual");
    const boss = await account("merchant");
    // a second member of the same company
    const member = await account("merchant");
    await q(
      "update core.company_members set company_id = $1, role = 'user' where account_id = $2",
      [boss.company, member.id],
    );
    member.company = boss.company;
    const mine = (await order(me)).code;
    const theirs = [(await order(boss)).code, (await order(member)).code];

    const a = await open(me, mine);
    // opened by staff on the phone, on the customer's order
    const byStaff = await open(agent, mine);
    const b = await open(boss, theirs[0]!);
    const c = await open(member, theirs[1]!);
    const late = await call(
      "POST",
      "/v1/tickets",
      member,
      { order_code: theirs[0], category: "delay", message: "x" },
      randomUUID(),
    );
    expect(late.statusCode, JSON.stringify(late.json())).toBe(201);
    const d = late.json().ref as string;
    await open(other, (await order(other)).code);
    await contactRequest();
    const closed = [await open(me, mine), await open(member, theirs[1]!)];
    for (const ref of closed)
      expect((await patch(ops, ref, { state: "resolved" })).statusCode).toBe(200);

    const records: [string, string[], string][] = [
      [me.id, [a, byStaff], closed[0]!],
      [boss.company!, [b, c, d], closed[1]!],
    ];
    for (const [record, openRefs, resolved] of records) {
      const counts = { open: openRefs.length, mine: 0, due_soon: 0, resolved: 1 };
      const base = `?customer_record_id=${record}`;
      const all = await queue(agent, base);
      expect([all.items.map((i: Json) => i.ref), all.counts]).toEqual([openRefs, counts]);
      const done = await queue(agent, `${base}&view=resolved`);
      expect([done.items.map((i: Json) => i.ref), done.counts]).toEqual([[resolved], counts]);
      const got: string[] = [];
      let cursor: string | null = null;
      do {
        const page: Json = await queue(
          agent,
          `${base}&limit=1${cursor ? `&cursor=${cursor}` : ""}`,
        );
        expect(page.counts).toEqual(counts);
        got.push(...page.items.map((i: Json) => i.ref));
        cursor = page.next_cursor;
      } while (cursor && got.length <= openRefs.length);
      expect(got).toEqual(openRefs);
    }
    // category still combines, and leaves the counts alone
    const delay = await queue(agent, `?customer_record_id=${boss.company}&category=delay`);
    expect([delay.items.map((i: Json) => i.ref), delay.counts.open]).toEqual([[d], 3]);
    // a member's account is not the company's record
    for (const unknown of [randomUUID(), member.id]) {
      const none = await queue(agent, `?customer_record_id=${unknown}`);
      expect([none.items, none.counts]).toEqual([
        [],
        { open: 0, mine: 0, due_soon: 0, resolved: 0 },
      ]);
    }
    expect((await call("GET", "/v1/tickets/queue?customer_record_id=nope", agent)).statusCode).toBe(
      400,
    );

    const url = `/v1/tickets/queue?customer_record_id=${me.id}`;
    for (const role of [
      "management",
      "operations",
      "agent",
      "logistics",
      "customer_service",
      "accountant",
      "admin",
    ])
      expect([role, (await call("GET", url, await account(role))).statusCode]).toEqual([role, 200]);
    for (const role of ["cashier", "driver", "individual", "merchant"])
      expect([role, (await call("GET", url, await account(role))).statusCode]).toEqual([role, 403]);
    expect((await call("GET", url)).statusCode).toBe(401);
  });
});

describe("BO-12: reply templates", () => {
  it("BO-12: created once, unique by title, changed field by field, retired and never deleted, audited", async () => {
    await q("delete from gestion.ticket_templates");
    const sc = await account("customer_service");
    const agent = await account("agent");
    const create = (body: object, key: string = randomUUID(), who = sc) =>
      call("POST", "/v1/ticket-templates", who, body, key);
    const key = randomUUID();
    const sent = { title: "  Retard  ", body_fr: " Désolé. ", body_ar: null };
    const made = await create(sent, key);
    matches("/v1/ticket-templates", "post", made);
    const t = made.json() as Json;
    expect([made.statusCode, t]).toEqual([
      201,
      {
        id: t.id,
        title: "Retard",
        body_fr: "Désolé.",
        body_ar: null,
        body_en: null,
        active: true,
      },
    ]);
    expect((await create(sent, key)).json()).toEqual(t);
    const taken = [422, "RULE_REFUSED", field("title", "titleTaken")];
    expect(errorOf(await create({ title: "RETARD", body_fr: "x" }))).toEqual(taken);
    for (const [body, fields] of [
      [{ title: "  ", body_fr: "x" }, field("title", "minLength")],
      [{ title: "a\u0000", body_fr: "x" }, field("title", "invalid")],
      [{ title: "ok", body_fr: " " }, field("body_fr", "minLength")],
      [{ title: "ok", body_fr: "x", body_en: "\u0000" }, field("body_en", "invalid")],
    ] as const)
      expect(errorOf(await create(body))).toEqual([400, "VALIDATION_FAILED", fields]);
    expect((await create({ title: "é".repeat(81), body_fr: "x" })).statusCode).toBe(400);
    expect((await create({ title: "ok", body_fr: "x".repeat(2001) })).statusCode).toBe(400);
    const second = (await create({ title: "Avarie", body_fr: "x", body_en: "y" })).json() as Json;

    const change = (body: object, id = t.id as string) =>
      call("PATCH", `/v1/ticket-templates/${id}`, sc, body);
    expect(errorOf(await change({ title: "avarie" }))).toEqual(taken);
    expect(errorOf(await change({ active: true }, randomUUID()))).toEqual([404, "NOT_FOUND", []]);
    expect((await change({ title: "Retard " })).statusCode).toBe(200);
    const changed = await change({ body_en: "Sorry.", active: false });
    matches("/v1/ticket-templates/{id}", "patch", changed);
    expect(changed.json()).toEqual({ ...t, body_en: "Sorry.", active: false });
    const list = await call("GET", "/v1/ticket-templates", agent);
    matches("/v1/ticket-templates", "get", list);
    expect(list.json()).toEqual([second, changed.json()]);
    expect((await create({ title: "n", body_fr: "x" }, randomUUID(), agent)).statusCode).toBe(403);
    expect(await audits(t.id as string)).toEqual([
      {
        action: "ticketTemplate.create",
        actor_id: sc.id,
        actor_role: "customer_service",
        details: {
          before: {},
          after: {
            title: "Retard",
            body_fr: "Désolé.",
            body_ar: null,
            body_en: null,
            active: true,
          },
        },
      },
      {
        action: "ticketTemplate.update",
        actor_id: sc.id,
        actor_role: "customer_service",
        details: {
          before: { body_en: null, active: true },
          after: { body_en: "Sorry.", active: false },
        },
      },
    ]);
  });
});

describe("BO-16 R804: a claim that waits 48 h for an answer", () => {
  const DELAY = CLAIM_REPLY_DELAY_HOURS * HOUR;
  const pass = (ms: number) => runStaffAlerts(workerDb, () => new Date(ms));
  const ticket = (ref: string) =>
    one("select id, waiting_since from core.tickets where ref = $1", [ref]);
  const alertsOf = async (ref: string) =>
    (
      await q(
        `select a.* from gestion.staff_alerts a join core.tickets t on t.id::text = a.entity_id
          where t.ref = $1 and a.kind = 'claimAnswerLate' order by a.created_at, a.id`,
        [ref],
      )
    ).rows as Json[];
  const listed = async (who: Who): Promise<Json[]> => {
    const r = await call("GET", "/v1/alerts?kind=claimAnswerLate&limit=100", who);
    expect(r.statusCode, JSON.stringify(r.json())).toBe(200);
    matches("/v1/alerts", "get", r);
    return r.json().items;
  };
  async function claim() {
    const me = await account("individual");
    const ref = await open(me, (await order(me)).code);
    return { me, ref, since: clock.now };
  }
  /** Moves the clock to the end of the delay of the wait that started at `since`, and runs one pass. */
  const late = async (since: number) => {
    clock.now = since + DELAY;
    await pass(clock.now);
  };

  it("BO-16 R804: one alert at exactly 48 h, for customer service, with the ref of the claim", async () => {
    const [sc, agent, admin] = [
      await account("customer_service"),
      await account("agent"),
      await account("admin"),
    ];
    const { ref, since } = await claim();
    const { id } = await ticket(ref);

    await pass(since + DELAY - 1);
    expect(await alertsOf(ref)).toEqual([]);
    await late(since);
    const rows = await alertsOf(ref);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      rule: "R804",
      recipient_role: "customer_service",
      entity: "ticket",
      entity_id: id,
      details: { ref },
      dedupe_key: `R804:${id}:${since * 1000}`,
      created_at: new Date(since + DELAY),
      handled_at: null,
    });

    const mine = (await listed(sc)).filter((a) => a.ticket_ref === ref);
    expect(mine).toEqual([
      expect.objectContaining({
        id: rows[0]!.id,
        kind: "claimAnswerLate",
        rule: "R804",
        order_id: null,
        tracking_number: null,
        document_number: null,
        ticket_ref: ref,
      }),
    ]);
    for (const who of [agent, admin]) expect(await listed(who)).toEqual([]);

    const events = (
      await q(
        `select payload from core.outbox where topic = 'live' and payload->'data'->>'alert_id' = $1
           and payload->>'name' = 'alert.created'`,
        [rows[0]!.id],
      )
    ).rows as Json[];
    expect(events.map((e) => e.payload.audience)).toEqual([{ roles: ["customer_service"] }]);
    expect(events[0]!.payload.data).toMatchObject({ ticket_ref: ref, order_id: null });

    await pass(clock.now + HOUR);
    expect(await alertsOf(ref)).toHaveLength(1);
  });

  it("BO-16 R804: an internal note keeps it open, a staff answer closes it, a new wait alerts again", async () => {
    const agent = await account("agent");
    const { me, ref, since } = await claim();
    await late(since);

    expect((await say(agent, ref, "Note", { internal: true })).statusCode).toBe(201);
    await pass((clock.now += HOUR));
    expect((await alertsOf(ref)).map((a) => a.handled_at)).toEqual([null]);

    expect((await say(agent, ref, "Nous vérifions.")).statusCode).toBe(201);
    await pass((clock.now += 60_000));
    const [first] = await alertsOf(ref);
    expect([first!.handled_at, first!.handled_by]).toEqual([new Date(clock.now), null]);

    const again = (clock.now += 60_000);
    expect((await say(me, ref, "Toujours rien.")).statusCode).toBe(201);
    await pass(again + DELAY - 1);
    expect(await alertsOf(ref)).toHaveLength(1);
    await late(again);
    expect((await alertsOf(ref)).map((a) => a.handled_at === null)).toEqual([false, true]);
  });

  it("BO-16 R804: nothing while the customer is asked or the claim is resolved; a reopen starts a new wait", async () => {
    const sc = await account("customer_service");
    const asked = await claim();
    expect((await say(sc, asked.ref, "Une photo ?", { awaits_client: true })).statusCode).toBe(201);
    const solved = await claim();
    expect((await patch(sc, solved.ref, { state: "resolved" })).statusCode).toBe(200);
    await late(solved.since + HOUR);
    expect(await alertsOf(asked.ref)).toEqual([]);
    expect(await alertsOf(solved.ref)).toEqual([]);

    const reopened = (clock.now += HOUR);
    expect((await patch(sc, solved.ref, { state: "open" })).statusCode).toBe(200);
    await pass(reopened + DELAY - 1);
    expect(await alertsOf(solved.ref)).toEqual([]);
    await late(reopened);
    expect(await alertsOf(solved.ref)).toHaveLength(1);

    // resolved while the alert is open: the server closes it
    expect((await patch(sc, solved.ref, { state: "resolved" })).statusCode).toBe(200);
    await pass((clock.now += 60_000));
    expect((await alertsOf(solved.ref)).map((a) => a.handled_by ?? a.handled_at)).toEqual([
      new Date(clock.now),
    ]);
  });

  it("BO-16 R804: handled by a click, it is not raised again for the same wait", async () => {
    const sc = await account("customer_service");
    const { ref, since } = await claim();
    await late(since);
    const [a] = await alertsOf(ref);
    const r = await call("PATCH", `/v1/alerts/${a!.id}`, sc, { handled: true });
    expect(r.statusCode, JSON.stringify(r.json())).toBe(200);
    expect(r.json().ticket_ref).toBe(ref);
    await pass((clock.now += 24 * HOUR));
    expect((await alertsOf(ref)).map((x) => x.handled_by)).toEqual([sc.id]);
  });

  it("BO-16 R804: a contact request is no claim, and a claim cannot become one", async () => {
    const contact = await contactRequest();
    const since = clock.now;
    const other = await claim();
    await late(other.since);
    expect((await ticket(contact)).waiting_since).toEqual(new Date(since));
    expect(await alertsOf(contact)).toEqual([]);
    expect(await alertsOf(other.ref)).toHaveLength(1);
    // a claim cannot turn into one (tickets_contact_anonymous)
    await expect(
      q("update core.tickets set category = 'contact' where ref = $1", [other.ref]),
    ).rejects.toMatchObject({ constraint: "tickets_contact_anonymous" });
  });

  it("BO-16 R804: only the worker runs the pass, and the app writes no alert", async () => {
    for (const [login, statement] of [
      ["fastgo_app", "select core.run_claim_answer_alerts(now(), 1)"],
      ["fastgo_app", "select gestion.claim_alert(gen_random_uuid(), 'T-1', 'k', now())"],
      ["fastgo_worker", "select gestion.claim_alert(gen_random_uuid(), 'T-1', 'k', now())"],
    ] as const) {
      const c = new pg.Client({ connectionString: testDb.url(login) });
      await c.connect();
      await expect(c.query(statement), statement).rejects.toMatchObject({ code: "42501" });
      await c.end();
    }
    await expect(q("select core.run_claim_answer_alerts(null, 1)")).rejects.toMatchObject({
      code: "22004",
    });
  });
});

describe("BO-12 DR21: claims live (`claim.changed`)", () => {
  const READERS = [
    "accountant",
    "admin",
    "agent",
    "customer_service",
    "logistics",
    "management",
    "operations",
  ];
  const HANDLERS = ["admin", "agent", "customer_service", "operations"];
  const events = async (ref: string) =>
    (
      await q(
        `select payload from core.outbox
          where topic = 'live' and payload->>'name' = 'claim.changed' and payload->'data'->>'ticket_ref' = $1`,
        [ref],
      )
    ).rows.map((r) => r.payload as Json);
  /** How many events `write` adds for the claim; each carries the ref only, and `roles` as its whole audience. */
  const emitted = async (ref: string, write: () => Promise<unknown>, roles = READERS) => {
    const before = (await events(ref)).length;
    await write();
    const after = await events(ref);
    for (const e of after) {
      expect(e.data).toEqual({ ticket_ref: ref });
      expect(Object.keys(e.audience)).toEqual(["roles"]);
      expect([...e.audience.roles].sort()).toEqual(roles);
    }
    return after.length - before;
  };
  const ok = async (r: Promise<Res>) => expect((await r).statusCode).toBeLessThan(300);

  it("BO-12 DR21: a claim, an answer, a note, a priority and a status each tell the roles that read claims", async () => {
    const me = await account("individual");
    const agent = await account("agent");
    const { code } = await order(me);
    let ref = "";
    await (async () => (ref = await open(me, code)))();
    expect(await events(ref)).not.toHaveLength(0);
    expect(await emitted(ref, () => ok(say(agent, ref, "Nous vérifions.")))).toBeGreaterThan(0);
    expect(
      await emitted(ref, () => ok(say(agent, ref, "Note", { internal: true }))),
    ).toBeGreaterThan(0);
    expect(await emitted(ref, () => ok(patch(agent, ref, { priority: "high" })))).toBe(1);
    expect(await emitted(ref, () => ok(patch(agent, ref, { state: "resolved" })))).toBe(1);
  });

  it("BO-12 DR21: a contact request tells the roles that handle claims only", async () => {
    const agent = await account("agent");
    let ref = "";
    await (async () => (ref = await contactRequest()))();
    expect(await events(ref)).not.toHaveLength(0);
    expect(await emitted(ref, () => ok(patch(agent, ref, { priority: "high" })), HANDLERS)).toBe(1);
  });

  it("BO-12: a write that changes nothing and a change rolled back tell nobody", async () => {
    const me = await account("individual");
    const { code } = await order(me);
    const ref = await open(me, code);
    const same = () => q("update core.tickets set priority = priority where ref = $1", [ref]);
    expect(await emitted(ref, same)).toBe(0);
    const rolledBack = async () => {
      await q("begin");
      await q("update core.tickets set priority = 'critical' where ref = $1", [ref]);
      expect(await events(ref)).not.toHaveLength(0);
      await q("rollback");
    };
    expect(await emitted(ref, rolledBack)).toBe(0);
  });
});

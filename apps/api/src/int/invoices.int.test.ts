/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { bundledSpecPath } from "../http/spec.ts";
import { invoicesOptions } from "../invoices/wiring.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { account } from "./cash-seed.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// INV1 (FIN-01, ESP-05): the invoice routes over HTTP, against a real database and Redis. The making of the invoices is in invoices-db.int.test.ts.
// Scenario IDs: DR25 (who reads), EX09 (own, company, another's is 404), T22 (the amounts as read), R602 (the buyer as written at issue).

const ORIGIN = "https://gofast.example";
const STAFF = ["management", "operations", "customer_service", "accountant", "admin"] as const;
const REFUSED = ["agent", "logistics", "cashier", "driver"] as const;

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(auth, invoicesOptions({ db: appDb }));
  app = await createApp(
    { trustProxy: false },
    {
      ...auth,
      controllers: merged.controllers,
      providers: merged.providers,
      idempotency: new DbIdempotencyStore(appDb),
    },
  );
}, 240_000);
afterAll(async () => {
  await app?.close();
  await appDb?.close();
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
});

type Json = Record<string, any>;
const spec = parse(readFileSync(bundledSpecPath(), "utf8")) as Json;
const ajv = new Ajv2020({ strict: false, validateSchema: false });
const deref = (node: Json): Json =>
  typeof node.$ref === "string"
    ? deref(
        (node.$ref as string)
          .split("/")
          .slice(1)
          .reduce((n: Json, k: string) => n[k], spec),
      )
    : node;
/** The answer's body against the contract's schema for that status (RV-12): it can fail. */
const matchesContract = (path: string, status: number, body: unknown): boolean => {
  const validate = ajv.compile({
    ...deref(spec.paths[path].get.responses[String(status)]).content["application/json"].schema,
    components: spec.components,
  });
  const ok = validate(body);
  if (!ok) console.error(JSON.stringify(validate.errors, null, 1));
  return ok as boolean;
};
const get = (url: string, cookie?: string) =>
  app.inject({
    method: "GET",
    url,
    remoteAddress: "10.34.0.1",
    headers: cookie ? { cookie: `session=${cookie}`, origin: ORIGIN } : {},
  });

type Who = { id: string; cookie: string; company?: string; address?: string; recipient?: string };
async function signIn(id: string, role: string): Promise<string> {
  const customer = role === "individual" || role === "merchant";
  const validFrom = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
  const driver =
    role === "driver"
      ? {
          deviceId: (
            await q(
              `insert into core.driver_devices (driver_id, device_hash, pin_hash) values ($1, $2, 'x') returning id`,
              [id, randomUUID().replace(/-/g, "").padEnd(43, "A")],
            )
          ).rows[0].id as string,
          bearer: false,
        }
      : undefined;
  return new SessionStore(redis).create(id, !customer, validFrom, driver);
}
async function person(role: string, company?: string): Promise<Who> {
  const id = await account(testDb, role);
  let companyId = company;
  if (role === "merchant") {
    companyId ??= (
      await q(
        `insert into core.companies (legal_name, tax_number) values ('Societe Fictive', 'TN-FAKE-77') returning id`,
      )
    ).rows[0].id as string;
    await q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
      [companyId, id],
    );
  }
  return { id, cookie: await signIn(id, role), company: companyId };
}

/** An invoice of a delivered order of `who`, issued at `at` (the trigger does not run here: replica role; the real trigger is in invoices-db.int.test.ts). */
let seq = 0;
async function invoice(
  who: Who,
  at: string,
  over: { base?: number; vat?: number | null } = {},
): Promise<string> {
  const base = over.base ?? 10000;
  const company = who.company !== undefined;
  seq += 1;
  const id = (
    await q(
      `insert into core.orders (tracking_number, owner_account_id, owner_company_id, created_by, service, payment_mode, freight_payer,
                                total_millimes, lines, null_lines, pickup_address_id, recipient_id)
       values ($1, $2, $3, $4, 'standard', 'cashPickup', 'sender', $5, $6::jsonb, $7, $8, $9) returning id`,
      [
        `FG-V${String(seq).padStart(3, "0")}-0000`,
        company ? null : who.id,
        company ? who.company : null,
        who.id,
        base + (over.vat ?? 0),
        JSON.stringify([
          { kind: "base", millimes: base },
          { kind: "vat", millimes: over.vat ?? null },
          { kind: "stamp", millimes: null },
        ]),
        over.vat == null ? ["vat", "stamp"] : ["stamp"],
        who.address,
        who.recipient,
      ],
    )
  ).rows[0].id as string;
  await q("begin");
  await q("set local session_replication_role = replica");
  await q("update core.orders set status = 'delivered' where id = $1", [id]);
  await q("commit");
  return (await q("select gestion.issue_invoice($1, $2::timestamptz) as id", [id, at])).rows[0]
    .id as string;
}
/** A private customer with their own address and recipient (an order needs them, owned by the same account). */
async function customer(): Promise<Who> {
  const w = await person("individual");
  w.address = (
    await q(
      `insert into core.addresses (owner_account_id, line) values ($1, 'Rue Test') returning id`,
      [w.id],
    )
  ).rows[0].id;
  w.recipient = (
    await q(
      `insert into core.recipients (owner_account_id, name, phone_e164, address_id) values ($1, 'Destinataire', '+21620000077', $2) returning id`,
      [w.id, w.address],
    )
  ).rows[0].id;
  return w;
}
/** A member of a company (a new one, or `company`), with the company's address and recipient. */
async function merchant(company?: string): Promise<Who> {
  const w = await person("merchant", company);
  if (!company) {
    w.address = (
      await q(
        `insert into core.addresses (owner_company_id, line) values ($1, 'Rue Societe') returning id`,
        [w.company],
      )
    ).rows[0].id;
    await q(`update core.companies set billing_address_id = $2 where id = $1`, [
      w.company,
      w.address,
    ]);
    w.recipient = (
      await q(
        `insert into core.recipients (owner_company_id, name, phone_e164) values ($1, 'Destinataire', '+21620000078') returning id`,
        [w.company],
      )
    ).rows[0].id;
  } else {
    const o = (
      await q(
        `select pickup_address_id, recipient_id from core.orders where owner_company_id = $1 limit 1`,
        [company],
      )
    ).rows[0];
    w.address =
      o?.pickup_address_id ??
      (await q(`select id from core.addresses where owner_company_id = $1 limit 1`, [company]))
        .rows[0].id;
    w.recipient =
      o?.recipient_id ??
      (await q(`select id from core.recipients where owner_company_id = $1 limit 1`, [company]))
        .rows[0].id;
  }
  return w;
}
const ids = (r: { json: () => any }) => (r.json().items as { id: string }[]).map((i) => i.id);

describe("DR25: who reads the invoices", () => {
  it("DR25: management, operations, customer service, the accountant and admin read every invoice; agent, logistics, cashier and driver get 403", async () => {
    const c = await customer();
    const inv = await invoice(c, "2026-12-01T09:00:00Z");
    for (const role of STAFF) {
      const w = await person(role);
      const list = await get("/v1/invoices?limit=100", w.cookie);
      expect([role, list.statusCode]).toEqual([role, 200]);
      expect(ids(list)).toContain(inv);
      expect([role, (await get(`/v1/invoices/${inv}`, w.cookie)).statusCode]).toEqual([role, 200]);
    }
    for (const role of REFUSED) {
      const w = await person(role);
      expect([role, (await get("/v1/invoices", w.cookie)).statusCode]).toEqual([role, 403]);
      expect([role, (await get(`/v1/invoices/${inv}`, w.cookie)).statusCode]).toEqual([role, 403]);
    }
    expect((await get("/v1/invoices")).statusCode).toBe(401);
  });
});

describe("EX09: a customer's own invoices", () => {
  it("EX09: an individual lists and reads their own; another individual's is 404, the same answer as an unknown id", async () => {
    const a = await customer();
    const b = await customer();
    const inv = await invoice(a, "2026-12-02T09:00:00Z");
    expect(ids(await get("/v1/invoices", a.cookie))).toEqual([inv]);
    expect(await get(`/v1/invoices/${inv}`, a.cookie).then((r) => r.statusCode)).toBe(200);
    expect(ids(await get("/v1/invoices", b.cookie))).toEqual([]);
    const other = await get(`/v1/invoices/${inv}`, b.cookie);
    const unknown = await get(`/v1/invoices/${randomUUID()}`, b.cookie);
    expect(other.statusCode).toBe(404);
    expect(unknown.statusCode).toBe(404);
    expect(other.json().error.code).toBe(unknown.json().error.code);
  });

  it("EX09: a merchant reads the company's invoices whoever ordered, as a current member; a stranger company gets 404", async () => {
    const owner = await merchant();
    const colleague = await merchant(owner.company);
    const stranger = await merchant();
    const byColleague = await invoice(colleague, "2026-12-03T09:00:00Z");
    for (const w of [owner, colleague]) {
      expect(ids(await get("/v1/invoices", w.cookie))).toEqual([byColleague]);
      expect((await get(`/v1/invoices/${byColleague}`, w.cookie)).statusCode).toBe(200);
    }
    expect(ids(await get("/v1/invoices", stranger.cookie))).toEqual([]);
    expect((await get(`/v1/invoices/${byColleague}`, stranger.cookie)).statusCode).toBe(404);
  });

  it("EX09: a merchant never sees an individual's invoice, nor an individual a company's", async () => {
    const c = await customer();
    const m = await merchant();
    const mine = await invoice(c, "2026-12-04T09:00:00Z");
    const theirs = await invoice(m, "2026-12-04T10:00:00Z");
    expect((await get(`/v1/invoices/${mine}`, m.cookie)).statusCode).toBe(404);
    expect((await get(`/v1/invoices/${theirs}`, c.cookie)).statusCode).toBe(404);
    expect(ids(await get("/v1/invoices", c.cookie))).toEqual([mine]);
    expect(ids(await get("/v1/invoices", m.cookie))).toEqual([theirs]);
  });
});

describe("T22 R602: the answer", () => {
  it("T22: the list and the detail match the contract; amounts are integers in millimes, VAT and stamp null, lines carry the tracking number", async () => {
    const c = await customer();
    const inv = await invoice(c, "2026-12-05T09:00:00Z", { base: 12345 });
    const list = await get("/v1/invoices", c.cookie);
    expect(matchesContract("/v1/invoices", 200, list.json())).toBe(true);
    expect(list.json().items[0]).toMatchObject({
      id: inv,
      issued_at: "2026-12-05T09:00:00.000Z",
      customer_id: c.id,
      net_millimes: 12345,
      vat_millimes: null,
      stamp_millimes: null,
      total_millimes: 12345,
      due_millimes: 12345,
      status: "unpaid",
    });
    expect(list.json().items[0].number).toMatch(/^FAC-2026-\d{7}$/);
    expect(Object.keys(list.json().items[0]).sort()).toEqual([
      "credit_notes", // ESP-05, customers only
      "customer_id",
      "customer_name", // RA17
      "due_millimes",
      // MER2: null on a per-order invoice; `period` is given on a monthly one only.
      "due_on",
      "el_fatoora_status", // RA17
      "id",
      "issued_at",
      "net_millimes",
      "number",
      "overdue", // RA17
      "stamp_millimes",
      "status",
      "total_millimes",
      "vat_millimes",
    ]);
    const detail = await get(`/v1/invoices/${inv}`, c.cookie);
    expect(matchesContract("/v1/invoices/{id}", 200, detail.json())).toBe(true);
    expect(detail.json().buyer).toEqual({
      name: expect.stringContaining("Test individual"),
      address: null,
      tax_number: null,
    });
    expect(detail.json().lines).toEqual([
      expect.objectContaining({
        kind: "freight",
        parcel_index: null,
        service: "standard",
        net_millimes: 12345,
        vat_rate: null,
        tracking_number: expect.stringMatching(/^FG-/),
      }),
    ]);
    // the guard's own check can fail: a body that breaks the contract is refused
    expect(matchesContract("/v1/invoices", 200, { items: [{ id: "x" }], next_cursor: null })).toBe(
      false,
    );
  });

  it("R602: a merchant's invoice carries the company as written at issue, and stays so when the company is renamed", async () => {
    const m = await merchant();
    const inv = await invoice(m, "2026-12-06T09:00:00Z", { base: 9000, vat: 1710 });
    await q("update core.companies set legal_name = 'Societe Fictive' where id = $1", [m.company]);
    const first = (await get(`/v1/invoices/${inv}`, m.cookie)).json();
    expect(first).toMatchObject({
      vat_millimes: 1710,
      total_millimes: 10710,
      buyer: { name: "Societe Fictive", address: "Rue Societe", tax_number: "TN-FAKE-77" },
    });
    await q(
      "update core.companies set legal_name = 'Nouveau Nom', tax_number = null where id = $1",
      [m.company],
    );
    expect((await get(`/v1/invoices/${inv}`, m.cookie)).json().buyer).toEqual(first.buyer);
  });
});

describe("the list: order, pages, filters", () => {
  it("newest issued first; the cursor walks every invoice once; a bad cursor is a 400", async () => {
    const c = await customer();
    const made: string[] = [];
    for (let i = 0; i < 5; i++) made.push(await invoice(c, `2026-11-0${i + 1}T09:00:00Z`));
    const seen: string[] = [];
    let url = "/v1/invoices?limit=2";
    for (let page = 0; page < 5; page++) {
      const r = await get(url, c.cookie);
      expect(r.statusCode).toBe(200);
      seen.push(...ids(r));
      if (!r.json().next_cursor) break;
      url = `/v1/invoices?limit=2&cursor=${encodeURIComponent(r.json().next_cursor)}`;
    }
    expect(seen).toEqual([...made].reverse());
    const bad = await get("/v1/invoices?cursor=bm90LWEtY3Vyc29y", c.cookie);
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.fields).toEqual([{ name: "cursor", reason: "invalid" }]);
  });

  it("status (repeatable), from and to (days in Africa/Tunis), number and customer_id filter; customer_id is staff only", async () => {
    const c = await customer();
    const jan31 = await invoice(c, "2027-01-31T22:30:00Z"); // 23:30 on 31 Jan in Tunis
    const feb1 = await invoice(c, "2027-01-31T23:30:00Z"); // 00:30 on 1 Feb in Tunis
    await q("update gestion.invoices set status = 'paid', due_millimes = 0 where id = $1", [feb1]);
    const list = async (qs: string, cookie = c.cookie) =>
      ids(await get(`/v1/invoices?${qs}`, cookie));
    expect(await list("from=2027-02-01&to=2027-02-01")).toEqual([feb1]);
    expect(await list("from=2027-01-31&to=2027-01-31")).toEqual([jan31]);
    expect(await list("status=paid")).toEqual([feb1]);
    expect(await list("status=paid&status=unpaid")).toEqual([feb1, jan31]);
    expect(await list("status=partial")).toEqual([]);
    const number = (await q("select number from gestion.invoices where id = $1", [jan31])).rows[0]
      .number as string;
    expect(await list(`number=${number}`)).toEqual([jan31]);
    expect(await list("number=FAC-2099-0000001")).toEqual([]);
    const staff = await person("accountant");
    expect(await list(`customer_id=${c.id}`, staff.cookie)).toEqual([feb1, jan31]);
    expect(await list(`customer_id=${randomUUID()}`, staff.cookie)).toEqual([]);
    for (const w of [c, await merchant()]) {
      const refused = await get(`/v1/invoices?customer_id=${w.id}`, w.cookie);
      expect(refused.statusCode).toBe(400);
      expect(refused.json().error).toMatchObject({
        code: "VALIDATION_FAILED",
        fields: [{ name: "customer_id", reason: "staffOnly" }],
      });
    }
    expect((await get("/v1/invoices?from=0000-01-01", c.cookie)).statusCode).toBe(400);
    expect((await get("/v1/invoices?status=nope", c.cookie)).statusCode).toBe(400);
  });
});

describe("ESP-05 R803: the credit notes on a customer's invoices", () => {
  /** A credit note in `status`, written by the owner with the guards off (the steps are tested in credit-notes.int.test.ts). */
  let av = 0;
  async function creditNote(inv: string, status: "proposed" | "approved" | "issued", at: string) {
    const [a, b, c] = [
      await person("customer_service"),
      await person("operations"),
      await person("accountant"),
    ];
    av += 1;
    const number = status === "issued" ? `AV-2026-${String(av).padStart(7, "0")}` : null;
    await q("begin");
    await q("set local session_replication_role = replica");
    const id = (
      await q(
        `insert into gestion.credit_notes (invoice_id, total_millimes, reason, proposed_by, proposed_at, status,
                                           approved_by, approved_at, issued_by, issued_at, number)
         values ($1, 500, 'erreur de tarif', $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
        [
          inv,
          a.id,
          at,
          status,
          status === "proposed" ? null : b.id,
          status === "proposed" ? null : at,
          status === "issued" ? c.id : null,
          status === "issued" ? at : null,
          number,
        ],
      )
    ).rows[0].id as string;
    await q("commit");
    return { id, number, issued_at: at, total_millimes: 500 };
  }

  it("ESP-05 R803 EX09: the issued ones are on the customer's list and detail, oldest first; not proposed or approved ones, not for another account, never for staff", async () => {
    for (const make of [customer, merchant]) {
      const a = await make();
      const b = await make();
      const inv = await invoice(a, "2026-12-07T09:00:00Z");
      const none = await invoice(a, "2026-12-06T09:00:00Z");
      const later = await creditNote(inv, "issued", "2026-12-09T09:00:00.000Z");
      const first = await creditNote(inv, "issued", "2026-12-08T09:00:00.000Z");
      await creditNote(inv, "proposed", "2026-12-09T10:00:00.000Z");
      await creditNote(inv, "approved", "2026-12-09T11:00:00.000Z");

      const list = await get("/v1/invoices", a.cookie);
      expect(matchesContract("/v1/invoices", 200, list.json())).toBe(true);
      expect(
        (list.json().items as { id: string; credit_notes: unknown }[]).map((i) => [
          i.id,
          i.credit_notes,
        ]),
      ).toEqual([
        [inv, [first, later]],
        [none, []],
      ]);
      const detail = await get(`/v1/invoices/${inv}`, a.cookie);
      expect(matchesContract("/v1/invoices/{id}", 200, detail.json())).toBe(true);
      expect(detail.json().credit_notes).toEqual([first, later]);

      expect((await get("/v1/invoices", b.cookie)).json().items).toEqual([]);
      expect((await get(`/v1/invoices/${inv}`, b.cookie)).statusCode).toBe(404);

      const staff = await person("accountant");
      const all = await get("/v1/invoices?limit=100", staff.cookie);
      expect((all.json().items as object[]).filter((i) => "credit_notes" in i)).toEqual([]);
      expect((await get(`/v1/invoices/${inv}`, staff.cookie)).json()).not.toHaveProperty(
        "credit_notes",
      );
    }
  });
});

describe("BO-10: the invoices of one customer record", () => {
  it("BO-10 DR25: customer_record_id brings a company's invoices of every member, or a private customer's", async () => {
    const c = await customer();
    const boss = await merchant();
    const member = await merchant(boss.company);
    // the same member, buying in their own name
    const own = { ...(await customer()), id: member.id };
    await q("update core.addresses set owner_account_id = $2 where id = $1", [own.address, own.id]);
    await q("update core.recipients set owner_account_id = $2 where id = $1", [
      own.recipient,
      own.id,
    ]);
    const mine = await invoice(c, "2026-12-03T09:00:00Z");
    const first = await invoice(boss, "2026-12-03T10:00:00Z");
    const second = await invoice(member, "2026-12-03T11:00:00Z");
    const alone = await invoice(own, "2026-12-03T12:00:00Z");
    const record = (id: string) => `/v1/invoices?customer_record_id=${id}`;

    const staff = await person("accountant");
    for (const [id, want] of [
      [boss.company!, [second, first]],
      [c.id, [mine]],
      [member.id, [alone]],
      [boss.id, []],
      [randomUUID(), []],
    ] as const)
      expect(ids(await get(record(id), staff.cookie))).toEqual(want);
    for (const role of STAFF) {
      const res = await get(record(c.id), (await person(role)).cookie);
      expect([role, res.statusCode]).toEqual([role, 200]);
    }
    for (const role of ["agent", "logistics", "cashier"]) {
      const res = await get(record(c.id), (await person(role)).cookie);
      expect([role, res.statusCode]).toEqual([role, 403]);
    }
    for (const w of [c, boss]) {
      const refused = await get(record(w.company ?? w.id), w.cookie);
      expect(refused.statusCode).toBe(400);
      expect(refused.json().error).toMatchObject({
        code: "VALIDATION_FAILED",
        fields: [{ name: "customer_record_id", reason: "staffOnly" }],
      });
    }
    expect((await get("/v1/invoices?customer_record_id=nope", staff.cookie)).statusCode).toBe(400);
  });
});

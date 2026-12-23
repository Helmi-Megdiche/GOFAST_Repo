/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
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
import { reportsOptions } from "../reports/wiring.ts";
import { account } from "./cash-seed.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";
import { SIGNED_IN_ROLES } from "./rights-matrix.ts";

// RA17 (FIN-02, FIN-03, FIN-07, DR25, DR02): the late and TTN filters of the invoice list and the totals above it, over HTTP, against a real database
// and Redis (needs Docker). Invoices are made by the real issuer; the month, due date, balance and TTN state are then set by the owner with the
// guards off. Every expected figure is worked out by hand from those rows.

const ORIGIN = "https://gofast.example";
const STAFF: readonly string[] = [
  "management",
  "operations",
  "customer_service",
  "accountant",
  "admin",
];

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
/** The API clock (RV-08), set by each test. */
let clock = new Date("2027-03-15T10:00:00.000Z");
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const now = () => clock;
  const merged = mergeOptions(
    auth,
    invoicesOptions({ db: appDb, now }),
    reportsOptions({ db: appDb, now }),
  );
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

/** Each test reads totals and whole lists: it starts with no invoice. */
beforeEach(async () => {
  await asOwner(async () => {
    for (const table of ["ttn_submissions", "credit_notes", "invoice_lines", "invoices"])
      await q(`delete from gestion.${table}`);
  });
});
/** The owner with the triggers off: the guards of R602 are not what these tests are about. */
async function asOwner(work: () => Promise<void>) {
  await q("begin");
  await q("set local session_replication_role = replica");
  try {
    await work();
    await q("commit");
  } catch (error) {
    await q("rollback");
    throw error;
  }
}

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
    remoteAddress: "10.34.0.9",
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
        `FG-R${String(seq).padStart(3, "0")}-0000`,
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
/** Makes a per-order invoice a monthly one, due on `dueOn` (0072: a monthly invoice has no order). */
const monthly = (id: string, dueOn: string) =>
  asOwner(async () => {
    await q(
      "update gestion.invoices set period = to_char(issued_at, 'YYYY-MM'), due_on = $2, source_order_id = null where id = $1",
      [id, dueOn],
    );
  });
const balance = (id: string, status: "partial" | "paid", due: number) =>
  asOwner(async () => {
    await q("update gestion.invoices set status = $2, due_millimes = $3 where id = $1", [
      id,
      status,
      due,
    ]);
  });
type TtnState = "queued" | "sending" | "accepted" | "rejected" | "notSent" | "noRow";
const ttn = (id: string, state: TtnState) =>
  asOwner(async () => {
    if (state === "noRow") {
      await q("delete from gestion.ttn_submissions where invoice_id = $1", [id]);
      return;
    }
    await q(
      `update gestion.ttn_submissions set status = $2::text,
              ttn_reference = case when $2::text = 'accepted' then 'TTN-FAKE-1' end,
              qr_payload = case when $2::text = 'accepted' then 'QR-FAKE' end,
              accepted_at = case when $2::text = 'accepted' then now() end,
              reject_code = case when $2::text = 'rejected' then 'E-FAKE' end
        where invoice_id = $1`,
      [id, state],
    );
  });

type Row = Json & { id: string };
const rows = async (url: string, cookie: string): Promise<Row[]> => {
  const res = await get(url, cookie);
  expect(res.statusCode, res.body).toBe(200);
  expect(matchesContract("/v1/invoices", 200, res.json())).toBe(true);
  return res.json().items as Row[];
};
const idsOf = (list: Row[]) => list.map((r) => r.id);
const totals = async (cookie: string): Promise<Json> => {
  const res = await get("/v1/invoice-totals", cookie);
  expect(res.statusCode, res.body).toBe(200);
  expect(matchesContract("/v1/invoice-totals", 200, res.json())).toBe(true);
  return res.json() as Json;
};
const nameOf = async (invoiceId: string): Promise<string> =>
  (await q("select buyer_name from gestion.invoices where id = $1", [invoiceId])).rows[0]
    .buyer_name as string;

describe("RA17: who reads the list's names and the totals", () => {
  it("DR25 DR02 RA17: every role: five staff read every customer_name, a customer only their own invoices, the others 403; the totals are for the four DR02 roles", async () => {
    const c = await customer();
    const m = await merchant();
    const mine = await invoice(c, "2027-03-01T09:00:00Z");
    const theirs = await invoice(m, "2027-03-02T09:00:00Z");
    const names = { [mine]: await nameOf(mine), [theirs]: await nameOf(theirs) };
    for (const role of SIGNED_IN_ROLES) {
      const who = role === "individual" ? c : role === "merchant" ? m : await person(role);
      const list = await get("/v1/invoices?limit=100", who.cookie);
      const expected =
        role === "individual"
          ? [mine]
          : role === "merchant"
            ? [theirs]
            : STAFF.includes(role)
              ? [theirs, mine]
              : null;
      if (!expected) expect([role, list.statusCode]).toEqual([role, 403]);
      else
        expect([role, list.json().items.map((i: Row) => [i.id, i.customer_name])]).toEqual([
          role,
          expected.map((id) => [id, names[id]]),
        ]);
      const answer = await get("/v1/invoice-totals", who.cookie);
      expect([role, answer.statusCode]).toEqual([
        role,
        STAFF.includes(role) && role !== "customer_service" ? 200 : 403,
      ]);
    }
    expect((await get("/v1/invoice-totals")).statusCode).toBe(401);
  });
});

describe("RA17: late invoices", () => {
  it("DR25 FIN-07 RA17: late from the day after due_on in Tunis, with something still due; never without a due_on", async () => {
    const m = await merchant();
    const [dueLater, dueNow, paid, partial] = [
      await invoice(m, "2027-02-01T09:00:00Z"),
      await invoice(m, "2027-02-02T09:00:00Z"),
      await invoice(m, "2027-02-03T09:00:00Z"),
      await invoice(m, "2027-02-04T09:00:00Z"),
    ];
    const perOrder = await invoice(m, "2027-02-05T09:00:00Z");
    await monthly(dueLater, "2027-03-11");
    await monthly(dueNow, "2027-03-10");
    await monthly(paid, "2027-03-01");
    await monthly(partial, "2027-03-01");
    await balance(paid, "paid", 0);
    await balance(partial, "partial", 1);
    const staff = await person("accountant");
    const lateRows = async () => {
      const all = await rows("/v1/invoices", staff.cookie);
      const late = idsOf(all.filter((r) => r.overdue));
      expect(idsOf(await rows("/v1/invoices?overdue=true", staff.cookie))).toEqual(late);
      expect(idsOf(await rows("/v1/invoices?overdue=false", staff.cookie))).toEqual(
        idsOf(all.filter((r) => !r.overdue)),
      );
      expect(all).toHaveLength(5);
      for (const r of all) {
        const detail = (await get(`/v1/invoices/${r.id}`, staff.cookie)).json();
        expect(detail.overdue).toBe(r.overdue);
      }
      return late;
    };

    // 23:59:59 on 10 March in Tunis: what is due on the 10th is due today.
    clock = new Date("2027-03-10T22:59:59.999Z");
    expect(await lateRows()).toEqual([partial]);
    // 00:00 on 11 March in Tunis, still the 10th in UTC.
    clock = new Date("2027-03-10T23:00:00.000Z");
    expect(await lateRows()).toEqual([partial, dueNow]);
    expect((await get(`/v1/invoices/${perOrder}`, staff.cookie)).json().overdue).toBe(false);
  });
});

describe("RA17: the TTN state", () => {
  it("DR25 FIN-03 RA17: each state on the row and as a filter; `sending` and no row are queued", async () => {
    const c = await customer();
    const states = ["queued", "sending", "accepted", "rejected", "notSent", "noRow"] as const;
    const made = {} as Record<TtnState, string>;
    for (const [i, state] of states.entries()) {
      made[state] = await invoice(c, `2027-03-0${i + 1}T09:00:00Z`);
      await ttn(made[state], state);
    }
    const staff = await person("customer_service");
    const all = await rows("/v1/invoices", staff.cookie);
    expect(Object.fromEntries(all.map((r) => [r.id, r.el_fatoora_status]))).toEqual({
      [made.queued]: "queued",
      [made.sending]: "queued",
      [made.accepted]: "accepted",
      [made.rejected]: "rejected",
      [made.notSent]: "notSent",
      [made.noRow]: "queued",
    });
    for (const r of all) {
      const detail = (await get(`/v1/invoices/${r.id}`, staff.cookie)).json();
      expect(detail.el_fatoora.status).toBe(r.el_fatoora_status);
    }
    const filtered = async (qs: string) => idsOf(await rows(`/v1/invoices?${qs}`, staff.cookie));
    expect(await filtered("el_fatoora_status=queued")).toEqual([
      made.noRow,
      made.sending,
      made.queued,
    ]);
    expect(await filtered("el_fatoora_status=accepted")).toEqual([made.accepted]);
    expect(await filtered("el_fatoora_status=rejected")).toEqual([made.rejected]);
    expect(await filtered("el_fatoora_status=notSent")).toEqual([made.notSent]);
    expect(await filtered("el_fatoora_status=rejected&el_fatoora_status=notSent")).toEqual([
      made.notSent,
      made.rejected,
    ]);
    expect((await get("/v1/invoices?el_fatoora_status=sending", staff.cookie)).statusCode).toBe(
      400,
    );
  });

  it("DR25 FIN-03 FIN-07 RA17: the filters together hold across the pages of the cursor, no row lost or repeated", async () => {
    clock = new Date("2027-03-15T10:00:00.000Z");
    const m = await merchant();
    const wanted: { id: string; at: string }[] = [];
    // 0..9: even ones are late; the TTN state cycles, so late and queued-or-rejected rows are spread over the pages.
    const states = ["queued", "accepted", "rejected", "notSent", "sending"] as const;
    for (let i = 0; i < 10; i++) {
      const at = `2027-02-${10 + i}T09:00:00Z`;
      const id = await invoice(m, at);
      await monthly(id, i % 2 === 0 ? "2027-03-01" : "2027-04-01");
      const state = states[i % states.length]!;
      await ttn(id, state);
      if (i % 2 === 0 && state !== "accepted" && state !== "notSent") wanted.push({ id, at });
    }
    // By hand: i = 0 (queued), 2 (rejected) and 4 (sending); 6 is accepted and 8 is notSent.
    expect(wanted).toHaveLength(3);
    // Three that share an issue time, over a page end: the cursor then decides by id.
    for (let i = 0; i < 3; i++) {
      const at = "2027-02-21T09:00:00Z";
      const id = await invoice(m, at);
      await monthly(id, "2027-03-01");
      wanted.push({ id, at });
    }
    const expected = wanted
      .sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id))
      .map((w) => w.id);
    const staff = await person("operations");
    const seen: string[] = [];
    const base =
      "/v1/invoices?limit=2&overdue=true&el_fatoora_status=queued&el_fatoora_status=rejected";
    let url = base;
    let pages = 0;
    while (pages < 10) {
      const res = await get(url, staff.cookie);
      expect(res.statusCode, res.body).toBe(200);
      pages += 1;
      seen.push(...idsOf(res.json().items as Row[]));
      if (!res.json().next_cursor) break;
      url = `${base}&cursor=${encodeURIComponent(res.json().next_cursor)}`;
    }
    expect(pages).toBe(3);
    expect(seen).toEqual(expected);
  });
});

describe("RA17: the totals", () => {
  it("DR25 FIN-02 FIN-03 FIN-07 RA17: this month's invoices, the receivables, the late part and the TTN counts", async () => {
    const c = await customer();
    const late = await merchant();
    const onTime = await merchant();
    // 00:30 on 1 May in Tunis: in May.
    const a = await invoice(c, "2027-04-30T23:30:00Z", { base: 10000 });
    const b = await invoice(late, "2027-05-10T09:00:00Z", { base: 20000 });
    const paid = await invoice(c, "2027-05-12T09:00:00Z", { base: 30000 });
    // 23:30 on 30 April in Tunis: in April.
    const d = await invoice(onTime, "2027-04-30T22:30:00Z", { base: 40000 });
    // 00:30 on 1 June in Tunis: in June, not in the figures of May.
    const june = await invoice(c, "2027-05-31T23:30:00Z", { base: 50000 });
    const e = await invoice(late, "2027-03-05T09:00:00Z", { base: 7000 });
    await monthly(b, "2027-05-12");
    await monthly(d, "2027-05-20");
    await monthly(e, "2027-04-04");
    await balance(b, "partial", 5000);
    await balance(paid, "paid", 0);
    await balance(june, "paid", 0);
    await ttn(june, "accepted");
    await ttn(a, "rejected");
    await ttn(b, "queued");
    await ttn(paid, "accepted");
    await ttn(d, "sending");
    await ttn(e, "noRow");
    // An issued credit note of May, waiting for TTN: not taken off `invoiced`, not counted with the invoices.
    const issuer = await person("accountant");
    const [proposer, approver] = [await person("customer_service"), await person("operations")];
    await asOwner(async () => {
      const note = (
        await q(
          `insert into gestion.credit_notes (number, invoice_id, total_millimes, reason, status, proposed_by, proposed_at,
                                             approved_by, approved_at, issued_by, issued_at)
           values ('AV-2027-0000001', $1, 3000, 'erreur de tarif', 'issued', $2, $5, $3, $5, $4, $5) returning id`,
          [a, proposer.id, approver.id, issuer.id, "2027-05-13T09:00:00Z"],
        )
      ).rows[0].id as string;
      await q(
        "insert into gestion.ttn_submissions (credit_note_id, next_attempt_at) values ($1, now())",
        [note],
      );
    });
    clock = new Date("2027-05-15T10:00:00.000Z");

    const got = await totals(issuer.cookie);
    expect(got).toEqual({
      generated_at: "2027-05-15T10:00:00.000Z",
      month: "2027-05",
      // a, b and the paid one.
      invoiced: { total_millimes: 10000 + 20000 + 30000, invoices: 3 },
      // a, what is left of b, d and e; the paid one owes nothing.
      receivables: { due_millimes: 10000 + 5000 + 40000 + 7000, invoices: 4 },
      // b and e: d is not due yet, a has no due date.
      overdue: { due_millimes: 5000 + 7000, invoices: 2 },
      // b, d (sending) and e (no row); a.
      el_fatoora: { queued: 3, rejected: 1 },
    });

    const management = await person("management");
    const indicators = (await get("/v1/indicators?month=2027-05", management.cookie)).json();
    expect(indicators.receivables).toEqual({
      total_millimes: got.receivables.due_millimes,
      invoices: got.receivables.invoices,
      overdue_millimes: got.overdue.due_millimes,
      overdue_invoices: got.overdue.invoices,
    });
    const overdue = async (company: string) =>
      (await q("select core.customer_overdue('merchant', $1, $2) as late", [company, clock]))
        .rows[0].late as boolean;
    expect(await overdue(late.company!)).toBe(true);
    expect(await overdue(onTime.company!)).toBe(false);
  });

  it("DR25 RA17: with no invoice every figure is 0", async () => {
    clock = new Date("2027-05-15T10:00:00.000Z");
    const staff = await person("admin");
    expect(await totals(staff.cookie)).toEqual({
      generated_at: "2027-05-15T10:00:00.000Z",
      month: "2027-05",
      invoiced: { total_millimes: 0, invoices: 0 },
      receivables: { due_millimes: 0, invoices: 0 },
      overdue: { due_millimes: 0, invoices: 0 },
      el_fatoora: { queued: 0, rejected: 0 },
    });
  });
});

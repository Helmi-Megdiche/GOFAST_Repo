/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { alertsOptions } from "../alerts/wiring.ts";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { FakeTtn } from "../invoices/ttn/fake-ttn.ts";
import { runTtnOutbox } from "../invoices/ttn/run-ttn.ts";
import { UnsignedSigner } from "../invoices/ttn/signer.ts";
import { invoicesOptions } from "../invoices/wiring.ts";
import { paymentsOptions } from "../payments/wiring.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { account } from "./cash-seed.ts";
import { expectDbError, startRedis, startTestDb, type TestDb } from "./harness.ts";

// MER2 (FIN-02, R601 R602 R603, D10): the monthly grouped invoice of a merchant, against a real database and Redis. The orders end through the real
// trigger; `ended_at` is written by the test (orders_touch off for that statement) so a month can be chosen.

const ORIGIN = "https://gofast.example";

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
/** The API clock (RV-08), moved by the tests. */
let clock = new Date("2026-12-21T10:00:00Z");
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const rows = async (text: string, values: unknown[] = []) =>
  (await q(text, values)).rows as Record<string, any>[];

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
    paymentsOptions({ db: appDb, now }),
    alertsOptions({ db: appDb, now }),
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

const headers = (cookie?: string): Record<string, string> =>
  cookie ? { cookie: `session=${cookie}`, origin: ORIGIN } : {};
const get = (url: string, cookie?: string) =>
  app.inject({ method: "GET", url, remoteAddress: "10.34.0.1", headers: headers(cookie) });
const post = (url: string, cookie: string, body?: object, key: string = randomUUID()) =>
  app.inject({
    method: "POST",
    url,
    remoteAddress: "10.34.0.1",
    ...(body === undefined ? {} : { payload: body }),
    headers: { ...headers(cookie), "idempotency-key": key },
  });
const codes = (r: { statusCode: number; json: () => any }) => [
  r.statusCode,
  r.json().error?.code,
  r.json().error?.fields?.[0]?.reason,
];

type Who = { id: string; cookie: string };
async function staff(role: string): Promise<Who> {
  const id = await account(testDb, role);
  const validFrom = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
  const customer = role === "merchant";
  return { id, cookie: await new SessionStore(redis).create(id, !customer, validFrom) };
}

type Company = Who & { company: string; address: string; recipient: string; name: string };
let companies = 0;
/** A company with one member, a billing address and, unless `terms` is null, an approved contract. */
async function company(name: string, terms: number | null = 30): Promise<Company> {
  companies += 1;
  const who = await staff("merchant");
  const id = (
    await q(`insert into core.companies (legal_name, tax_number) values ($1, $2) returning id`, [
      name,
      `TN-FAKE-${companies}`,
    ])
  ).rows[0].id as string;
  await q(
    "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
    [id, who.id],
  );
  const address = (
    await q(
      `insert into core.addresses (owner_company_id, line) values ($1, 'Rue Societe') returning id`,
      [id],
    )
  ).rows[0].id as string;
  await q(`update core.companies set billing_address_id = $2 where id = $1`, [id, address]);
  const recipient = (
    await q(
      `insert into core.recipients (owner_company_id, name, phone_e164) values ($1, 'Destinataire', '+21620000078') returning id`,
      [id],
    )
  ).rows[0].id as string;
  if (terms !== null) await contract(id, terms, who.id);
  return { ...who, company: id, address, recipient, name };
}
async function contract(companyId: string, terms: number, by: string): Promise<string> {
  const id = (
    await q(
      "insert into core.contracts (company_id, credit_limit_millimes, payment_terms_days, cod_cycle, created_by) values ($1, 0, $2, 'weekly', $3) returning id",
      [companyId, terms, by],
    )
  ).rows[0].id as string;
  await q(
    "update core.contracts set status = 'approved', approved_by = $2, approved_at = now() where id = $1",
    [id, by],
  );
  return id;
}

let seq = 0;
type OrderOpts = {
  mode?: "account" | "cashPickup";
  base?: number;
  vat?: number | null;
  parcels?: number;
  /** R207: inside the total, with their line. */
  surcharges?: { code: string; millimes: number; ceiling_millimes: number }[];
};
async function order(c: Company, o: OrderOpts = {}) {
  seq += 1;
  const base = o.base ?? 10000;
  const vat = o.vat ?? null;
  const surcharges = o.surcharges ?? [];
  const extra = surcharges.reduce((sum, s) => sum + s.millimes, 0);
  const tracking = `FG-D${String(seq).padStart(3, "0")}-0000`;
  const id = (
    await q(
      `insert into core.orders (tracking_number, owner_company_id, created_by, service, payment_mode, freight_payer,
                                total_millimes, lines, null_lines, pickup_address_id, recipient_id, surcharges)
       values ($1, $2, $3, 'standard', $4, 'sender', $5, $6::jsonb, $7, $8, $9, $10::jsonb) returning id`,
      [
        tracking,
        c.company,
        c.id,
        o.mode ?? "account",
        base + extra + (vat ?? 0),
        JSON.stringify([
          { kind: "base", millimes: base },
          ...(extra > 0 ? [{ kind: "surcharge", millimes: extra }] : []),
          { kind: "vat", millimes: vat },
          { kind: "stamp", millimes: null },
        ]),
        vat === null ? ["vat", "stamp"] : ["stamp"],
        c.address,
        c.recipient,
        JSON.stringify(surcharges),
      ],
    )
  ).rows[0].id as string;
  const parcels: string[] = [];
  for (let p = 1; p <= (o.parcels ?? 1); p++)
    parcels.push(
      (
        await q(
          `insert into core.parcels (order_id, size, weight_declared_g, proof_level, position, cod_millimes)
           values ($1, 'small', 800, 'codeOrPhotoWithPosition', $2, 0) returning id`,
          [id, p],
        )
      ).rows[0].id as string,
    );
  return { id, tracking, parcels };
}
/** Ends the order in one transaction, at `at`, with the invoice trigger (a deferred constraint trigger) running at COMMIT. */
async function end(
  id: string,
  at: string,
  status = "delivered",
  extra: { cancelFee?: number; returnFees?: [string, number][]; company?: string } = {},
): Promise<void> {
  await q("alter table core.orders disable trigger orders_touch");
  try {
    await q("begin");
    for (const [parcel, amount] of extra.returnFees ?? [])
      await q(
        "insert into core.return_charges (parcel_id, order_id, company_id, amount_millimes) values ($1, $2, $3, $4)",
        [parcel, id, extra.company, amount],
      );
    await q(
      `update core.orders set status = $2, ended_at = $3::timestamptz,
         cancel_fee = case when $2 <> 'canceled' then null when $4::bigint is null then 'none' else 'applies' end,
         cancel_fee_millimes = $4::bigint,
         canceled_at = case when $2 = 'canceled' then $3::timestamptz else canceled_at end
       where id = $1`,
      [id, status, at, extra.cancelFee ?? null],
    );
    await q("commit");
  } catch (e) {
    await q("rollback");
    throw e;
  } finally {
    await q("alter table core.orders enable trigger orders_touch");
  }
}
const draftsOf = (companyId: string) =>
  rows("select * from gestion.invoice_drafts where company_id = $1 order by period", [companyId]);
const linesOf = (draft: string) =>
  rows("select * from gestion.invoice_draft_lines where draft_id = $1 order by position", [draft]);
const lastNumber = async (year: number): Promise<number> =>
  (
    await rows(
      "select last_number from gestion.invoice_counters where kind = 'invoice' and year = $1",
      [year],
    )
  )[0]?.last_number ?? 0;
const fac = (year: number, n: number) => `FAC-${year}-${String(n).padStart(7, "0")}`;

let accountant: Who;
let ops: Who;
beforeAll(async () => {
  accountant = await staff("accountant");
  ops = await staff("operations");
});

describe("T22 FIN-02 R601: the lines gather in the month's draft", () => {
  it("T22 FIN-02: two account orders of one company ending in one Tunis month land in one draft, one per company and month; 23:30 UTC on 30 Nov is December", async () => {
    const a = await company("Societe Alpha");
    const b = await company("Societe Beta");
    const o1 = await order(a, { base: 10000 });
    const o2 = await order(a, { base: 7000 });
    const o3 = await order(a, { base: 3000 });
    const other = await order(b);
    await end(o1.id, "2026-11-10T10:00:00Z");
    await end(o2.id, "2026-11-30T22:30:00Z"); // 23:30 in Tunis, still November
    await end(o3.id, "2026-11-30T23:30:00Z"); // 00:30 on 1 December in Tunis
    await end(other.id, "2026-11-11T10:00:00Z");
    const drafts = await draftsOf(a.company);
    expect(drafts.map((d) => [d.period, d.status, d.invoice_id])).toEqual([
      ["2026-11", "open", null],
      ["2026-12", "open", null],
    ]);
    expect((await linesOf(drafts[0]!.id)).map((l) => [l.order_id, l.kind, l.net_millimes])).toEqual(
      [
        [o1.id, "freight", "10000"],
        [o2.id, "freight", "7000"],
      ],
    );
    expect((await linesOf(drafts[1]!.id)).map((l) => l.order_id)).toEqual([o3.id]);
    expect(await draftsOf(b.company)).toHaveLength(1);
    // No per-order invoice for an account order.
    expect(
      await rows("select id from gestion.invoices where source_order_id = any($1::uuid[])", [
        [o1.id, o2.id, o3.id],
      ]),
    ).toEqual([]);
  });

  it("T22 FIN-02 R605: a returned order adds its freight and one returnFee line per charged parcel, a canceled one its fee; lost adds nothing; a cash order keeps its own invoice", async () => {
    const c = await company("Societe Gamma");
    const back = await order(c, { base: 9000, parcels: 2 });
    const canceled = await order(c);
    const freeCancel = await order(c);
    const lost = await order(c);
    const cash = await order(c, { mode: "cashPickup", base: 4000 });
    await end(back.id, "2026-11-05T10:00:00Z", "returned", {
      company: c.company,
      returnFees: [
        [back.parcels[0]!, 2000],
        [back.parcels[1]!, 2500],
      ],
    });
    await end(canceled.id, "2026-11-06T10:00:00Z", "canceled", { cancelFee: 1500 });
    await end(freeCancel.id, "2026-11-06T11:00:00Z", "canceled");
    await end(lost.id, "2026-11-06T12:00:00Z", "lost");
    await end(cash.id, "2026-11-07T10:00:00Z");
    const [draft, ...rest] = await draftsOf(c.company);
    expect(rest).toEqual([]);
    expect(
      (await linesOf(draft!.id)).map((l) => [l.order_id, l.kind, l.parcel_index, l.net_millimes]),
    ).toEqual([
      [back.id, "freight", null, "9000"],
      [back.id, "returnFee", 1, "2000"],
      [back.id, "returnFee", 2, "2500"],
      [canceled.id, "cancelFee", null, "1500"],
    ]);
    expect(
      await rows(
        "select total_millimes, period, due_on from gestion.invoices where source_order_id = $1",
        [cash.id],
      ),
    ).toEqual([{ total_millimes: "4000", period: null, due_on: null }]);
    // Idempotent per order.
    await q("select gestion.add_to_invoice_draft($1, now())", [back.id]);
    expect(await linesOf(draft!.id)).toHaveLength(4);
  });

  it("T22 FIN-02 (PROVISIONAL): an order ending in a month whose draft is issued goes to the next open month, and ending never fails", async () => {
    const c = await company("Societe Delta");
    const first = await order(c);
    await end(first.id, "2026-09-10T10:00:00Z");
    const [sep] = await draftsOf(c.company);
    clock = new Date("2026-10-02T10:00:00Z");
    expect((await post(`/v1/invoice-drafts/${sep!.id}/issue`, accountant.cookie)).statusCode).toBe(
      200,
    );
    const late = await order(c);
    await end(late.id, "2026-09-30T10:00:00Z");
    expect((await draftsOf(c.company)).map((d) => [d.period, d.status])).toEqual([
      ["2026-09", "issued"],
      ["2026-10", "open"],
    ]);
    expect((await rows("select status from core.orders where id = $1", [late.id]))[0]!.status).toBe(
      "delivered",
    );
  });
});

describe("T22 FIN-02 R602 R603: the accountant issues the month", () => {
  let c: Company;
  let draft: string;
  beforeAll(async () => {
    c = await company("Societe Epsilon", 45);
    const o1 = await order(c, { base: 10000, vat: 1900 });
    const o2 = await order(c, { base: 5000, vat: 950 });
    await end(o1.id, "2026-08-10T10:00:00Z");
    await end(o2.id, "2026-08-11T10:00:00Z");
    draft = (await draftsOf(c.company))[0]!.id;
  });

  it("T22 FIN-02: finance staff list and read the drafts with their totals (VAT of the freight lines only when every one has it, stamp null); a merchant gets 403", async () => {
    const list = await get(`/v1/invoice-drafts?company_id=${c.company}`, ops.cookie);
    expect(list.statusCode).toBe(200);
    const summary = {
      id: draft,
      company_id: c.company,
      company_name: "Societe Epsilon",
      period: "2026-08",
      status: "open",
      order_count: 2,
      net_millimes: 15000,
      vat_millimes: 2850,
      stamp_millimes: null,
      total_millimes: 17850,
      invoice_id: null,
      updated_at: "2026-08-11T10:00:00.000Z",
    };
    expect(list.json()).toEqual({ items: [summary], next_cursor: null });
    const detail = await get(`/v1/invoice-drafts/${draft}`, accountant.cookie);
    expect(detail.json()).toMatchObject(summary);
    expect(detail.json().lines.map((l: any) => [l.kind, l.net_millimes, l.vat_rate])).toEqual([
      ["freight", 10000, null],
      ["freight", 5000, null],
    ]);
    // Filters and pages: oldest month first, then company name.
    const all = await get("/v1/invoice-drafts?limit=100", ops.cookie);
    const keys = all.json().items.map((d: any) => `${d.period} ${d.company_name}`);
    expect(keys).toEqual([...keys].sort());
    expect(keys.length).toBeGreaterThan(2);
    const paged: string[] = [];
    let cursor = "";
    do {
      const page = (await get(`/v1/invoice-drafts?limit=2${cursor}`, ops.cookie)).json();
      paged.push(...page.items.map((d: any) => `${d.period} ${d.company_name}`));
      cursor = page.next_cursor ? `&cursor=${page.next_cursor}` : "";
    } while (cursor);
    expect(paged).toEqual(keys);
    const aug = await get("/v1/invoice-drafts?period=2026-08&status=open", ops.cookie);
    expect(aug.json().items.map((d: any) => d.id)).toEqual([draft]);
    expect((await get("/v1/invoice-drafts?cursor=zzz", ops.cookie)).statusCode).toBe(400);
    expect((await get(`/v1/invoice-drafts/${randomUUID()}`, ops.cookie)).statusCode).toBe(404);
    expect((await get("/v1/invoice-drafts", c.cookie)).statusCode).toBe(403);
    expect((await get(`/v1/invoice-drafts/${draft}`, c.cookie)).statusCode).toBe(403);
  });

  it("T22 FIN-02: refused with nothing written: not the accountant 403, month not over 409 periodOpen, no contract 409 noContract, no member 409 noBuyer, unknown 404", async () => {
    const before = await lastNumber(2026);
    clock = new Date("2026-08-31T22:59:59Z"); // 23:59:59 on 31 August in Tunis
    expect(codes(await post(`/v1/invoice-drafts/${draft}/issue`, accountant.cookie))).toEqual([
      409,
      "STATE_CONFLICT",
      "periodOpen",
    ]);
    clock = new Date("2026-12-21T10:00:00Z");
    expect((await post(`/v1/invoice-drafts/${draft}/issue`, ops.cookie)).statusCode).toBe(403);
    expect(
      (await post(`/v1/invoice-drafts/${randomUUID()}/issue`, accountant.cookie)).statusCode,
    ).toBe(404);
    const bare = await company("Societe Sans Contrat", null);
    const empty = await company("Societe Sans Membre");
    for (const x of [bare, empty]) await end((await order(x)).id, "2026-08-12T10:00:00Z");
    await q("delete from core.company_members where company_id = $1", [empty.company]);
    for (const [x, reason] of [
      [bare, "noContract"],
      [empty, "noBuyer"],
    ] as const) {
      const id = (await draftsOf(x.company))[0]!.id;
      expect(codes(await post(`/v1/invoice-drafts/${id}/issue`, accountant.cookie))).toEqual([
        409,
        "STATE_CONFLICT",
        reason,
      ]);
    }
    expect(await lastNumber(2026)).toBe(before);
    expect((await draftsOf(c.company))[0]!.status).toBe("open");
    // The database refuses a non-accountant too.
    await expectDbError(
      appDb.withActor(
        { userId: ops.id, accountId: ops.id, role: "operations" } as never,
        async (tx) => tx.execute(sql`select gestion.issue_invoice_draft(${draft}::uuid, now())`),
      ),
      /forbidden/,
    );
  });

  it("T22 FIN-02 R603: issued once: the next FAC number of the shared counter, due_on = Tunis date + terms, lines copied; replay, KEY_REUSED, alreadyIssued; then listed, paid and queued for TTN", async () => {
    clock = new Date("2026-12-31T23:30:00Z"); // 1 January 2027 in Tunis
    // The counter of 2027 is shared with the per-order invoices.
    await q(
      "insert into gestion.invoice_counters (kind, year, last_number) values ('invoice', 2027, 6) on conflict (kind, year) do update set last_number = 6",
    );
    const key = randomUUID();
    const issued = await post(
      `/v1/invoice-drafts/${draft}/issue`,
      accountant.cookie,
      undefined,
      key,
    );
    expect(issued.statusCode).toBe(200);
    const inv = issued.json();
    expect(inv).toMatchObject({
      number: fac(2027, 7),
      issued_at: "2026-12-31T23:30:00.000Z",
      customer_id: c.id,
      net_millimes: 15000,
      vat_millimes: 2850,
      stamp_millimes: null,
      total_millimes: 17850,
      due_millimes: 17850,
      status: "unpaid",
      period: "2026-08",
      due_on: "2027-02-15",
      buyer: {
        name: "Societe Epsilon",
        address: "Rue Societe",
        tax_number: expect.stringMatching(/^TN-FAKE/),
      },
    });
    expect(inv.lines.map((l: any) => [l.kind, l.net_millimes])).toEqual([
      ["freight", 10000],
      ["freight", 5000],
    ]);
    const replay = await post(
      `/v1/invoice-drafts/${draft}/issue`,
      accountant.cookie,
      undefined,
      key,
    );
    expect([replay.statusCode, replay.json()]).toEqual([200, inv]);
    const elsewhere = await post(
      `/v1/invoice-drafts/${randomUUID()}/issue`,
      accountant.cookie,
      undefined,
      key,
    );
    expect(codes(elsewhere).slice(0, 2)).toEqual([409, "KEY_REUSED"]);
    expect(codes(await post(`/v1/invoice-drafts/${draft}/issue`, accountant.cookie))).toEqual([
      409,
      "STATE_CONFLICT",
      "alreadyIssued",
    ]);
    expect(await lastNumber(2027)).toBe(7);
    expect((await get(`/v1/invoice-drafts/${draft}`, ops.cookie)).json()).toMatchObject({
      status: "issued",
      invoice_id: inv.id,
      updated_at: "2026-12-31T23:30:00.000Z",
    });
    const mine = await get("/v1/invoices", c.cookie);
    expect(mine.json().items).toEqual([
      expect.objectContaining({ id: inv.id, period: "2026-08", due_on: "2027-02-15" }),
    ]);
    expect(
      await rows("select status from gestion.ttn_submissions where invoice_id = $1", [inv.id]),
    ).toEqual([{ status: "queued" }]);
    const paid = await post("/v1/payments", accountant.cookie, {
      invoice_id: inv.id,
      amount_millimes: 17850,
      method: "transfer",
      reference: "VIR-FAKE-1",
      paid_on: "2027-01-01",
    });
    expect(paid.statusCode).toBe(201);
    expect((await get(`/v1/invoices/${inv.id}`, c.cookie)).json()).toMatchObject({
      status: "paid",
      due_millimes: 0,
    });
    const pdf = await get(`/v1/invoices/${inv.id}/pdf`, c.cookie);
    expect(pdf.statusCode).toBe(200);
  });

  it("T22 FIN-02 R602: an ended contract still gives the terms; an issued draft, its lines and the invoice never change", async () => {
    const x = await company("Societe Zeta", 10);
    await q("update core.contracts set status = 'ended', ended_at = now() where company_id = $1", [
      x.company,
    ]);
    await end((await order(x)).id, "2026-07-01T10:00:00Z");
    const id = (await draftsOf(x.company))[0]!.id;
    clock = new Date("2026-12-21T10:00:00Z");
    const issued = await post(`/v1/invoice-drafts/${id}/issue`, accountant.cookie);
    expect(issued.json()).toMatchObject({ due_on: "2026-12-31", vat_millimes: null });
    await expectDbError(
      q("update gestion.invoice_drafts set status = 'open' where id = $1", [id]),
      /R602/,
    );
    await expectDbError(q("delete from gestion.invoice_drafts where id = $1", [id]), /R602/);
    await expectDbError(
      q("update gestion.invoice_draft_lines set net_millimes = 1 where draft_id = $1", [id]),
      /never change/,
    );
    await expectDbError(
      q("delete from gestion.invoice_draft_lines where draft_id = $1", [id]),
      /never change/,
    );
    await expectDbError(
      q(
        `insert into gestion.invoice_draft_lines (draft_id, order_id, tracking_number, kind, service, net_millimes)
         values ($1, $2, 'FG-LATE-0000', 'freight', 'standard', 1)`,
        [id, (await order(x)).id],
      ),
      /R602/,
    );
    await expectDbError(q("truncate gestion.invoice_draft_lines"), /never change/);
    await expectDbError(q("truncate gestion.invoice_drafts cascade"), /R602|never change/);
    await expectDbError(
      q("update gestion.invoices set due_on = due_on + 1 where id = $1", [issued.json().id]),
      /R602/,
    );
    await expectDbError(
      q("update gestion.invoices set period = '2026-06' where id = $1", [issued.json().id]),
      /R602/,
    );
  });
});

describe("R604 RA10: the alert of a monthly invoice, which has no order, names the document", () => {
  it("R604 a refused monthly invoice: its number is in alert.created and in GET /v1/alerts; other kinds give null", async () => {
    const c = await company("Societe Omega", 30);
    await end((await order(c, { base: 7000 })).id, "2026-07-10T10:00:00Z");
    const draft = (await draftsOf(c.company))[0]!.id;
    const issued = await post(`/v1/invoice-drafts/${draft}/issue`, accountant.cookie);
    expect(issued.statusCode, issued.body).toBe(200);
    const inv = (
      await rows(
        "select i.id, i.number, i.source_order_id from gestion.invoices i join gestion.invoice_drafts d on d.invoice_id = i.id where d.id = $1",
        [draft],
      )
    )[0]!;
    expect(inv.source_order_id).toBeNull();
    // every other invoice of this file is sent first, so the refusal is this one's
    const worker = new Db(testDb.url("fastgo_worker"), 1);
    const send = (ttn: FakeTtn, ms: number) =>
      runTtnOutbox(worker, ttn, new UnsignedSigner(), {
        sendFrom: new Date("2020-01-01T00:00:00Z"),
        sellerTaxId: "0000000AAA000",
        now: () => new Date(Date.now() + ms),
        limit: 100,
      });
    await q(
      "update gestion.ttn_submissions set next_attempt_at = now() + interval '1 day' where invoice_id <> $1",
      [inv.id],
    );
    const ttn = new FakeTtn();
    ttn.rejectNext("bad-schema");
    expect(await send(ttn, 60_000)).toMatchObject({ claimed: 1, rejected: 1 });
    await worker.close();
    // a kind that is not about one document: null, whatever its details say
    await q(
      `insert into gestion.staff_alerts (kind, rule, recipient_role, entity, details, dedupe_key, created_at)
       values ('ttnDown', 'R604', 'accountant', 'ttn', '{"number":"FAC-2026-0000001"}', 'test:ttnDown', now())`,
    );
    const live = await rows(
      "select payload -> 'data' as data from core.outbox where topic = 'live' and payload ->> 'name' = 'alert.created' and payload -> 'data' ->> 'kind' in ('ttnRejected', 'ttnDown')",
    );
    expect(live.map((r) => [r.data.kind, r.data.order_id, r.data.document_number]).sort()).toEqual([
      ["ttnDown", null, null],
      ["ttnRejected", null, inv.number],
    ]);
    const list = await get("/v1/alerts?limit=100", accountant.cookie);
    expect(list.statusCode, list.body).toBe(200);
    expect(
      list
        .json()
        .items.map((i: any) => [i.kind, i.order_id, i.document_number])
        .sort(),
    ).toEqual([
      ["ttnDown", null, null],
      ["ttnRejected", null, inv.number],
    ]);
  });
});

describe("T22 FIN-02: the totals of a month", () => {
  const totals = (d: any) => [d.net_millimes, d.vat_millimes, d.stamp_millimes, d.total_millimes];
  async function issueMonth(c: Company) {
    clock = new Date("2026-12-21T10:00:00Z");
    const id = (await draftsOf(c.company))[0]!.id;
    const before = (await get(`/v1/invoice-drafts/${id}`, ops.cookie)).json();
    const issued = await post(`/v1/invoice-drafts/${id}/issue`, accountant.cookie);
    expect(issued.statusCode).toBe(200);
    return { before, invoice: issued.json() };
  }

  it("T22 FIN-02: a canceled order with a fee (no VAT) keeps the VAT of the freight: 11 500 net + 1 900 VAT = 13 400", async () => {
    const c = await company("Societe Eta");
    await end((await order(c, { base: 10000, vat: 1900 })).id, "2026-06-10T10:00:00Z");
    await end((await order(c)).id, "2026-06-11T10:00:00Z", "canceled", { cancelFee: 1500 });
    const { before, invoice } = await issueMonth(c);
    expect(totals(before)).toEqual([11500, 1900, null, 13400]);
    expect(totals(invoice)).toEqual([11500, 1900, null, 13400]);
  });

  it("T22 FIN-02 R605: a mixed draft (freight with VAT, return fee, cancel fee) shows the totals of the invoice it becomes", async () => {
    const c = await company("Societe Theta");
    const back = await order(c, { base: 9000, vat: 1710 });
    await end(back.id, "2026-05-05T10:00:00Z", "returned", {
      company: c.company,
      returnFees: [[back.parcels[0]!, 2000]],
    });
    await end((await order(c)).id, "2026-05-06T10:00:00Z", "canceled", { cancelFee: 1500 });
    const { before, invoice } = await issueMonth(c);
    expect(totals(before)).toEqual([12500, 1710, null, 14210]);
    expect(totals(invoice)).toEqual(totals(before));
  });

  it("T22 FIN-02: no VAT when one freight line lacks it, or when there is no freight line", async () => {
    const some = await company("Societe Iota");
    await end((await order(some, { base: 10000, vat: 1900 })).id, "2026-04-10T10:00:00Z");
    await end((await order(some, { base: 5000 })).id, "2026-04-11T10:00:00Z");
    const none = await company("Societe Kappa");
    await end((await order(none)).id, "2026-04-11T10:00:00Z", "canceled", { cancelFee: 1500 });
    expect(totals((await issueMonth(some)).invoice)).toEqual([15000, null, null, 15000]);
    expect(totals((await issueMonth(none)).invoice)).toEqual([1500, null, null, 1500]);
  });
});

describe("T22 FIN-02: an order ending while its month is issued", () => {
  /** Waits until a session of this database waits for a lock while running a statement like `like`. */
  async function waitingOnLock(like: string): Promise<void> {
    for (let i = 0; i < 100; i++) {
      const r = await q(
        "select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query ilike $1",
        [like],
      );
      if (r.rowCount) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`nothing waits on a lock: ${like}`);
  }
  /** A company with one line in the draft of `month`, and a second order that ends at `at` on its own connection. */
  async function race(name: string, month: string, run: (x: Race) => Promise<void>) {
    const c = await company(name);
    await end((await order(c)).id, `${month}-10T10:00:00Z`);
    const late = await order(c);
    const draft = (await draftsOf(c.company))[0]!.id as string;
    const other = new pg.Client({ connectionString: testDb.url("postgres") });
    await other.connect();
    await q("alter table core.orders disable trigger orders_touch");
    try {
      await other.query("begin");
      await run({
        c,
        draft,
        late: late.id,
        other,
        deliver: (at) =>
          other.query("update core.orders set status = 'delivered', ended_at = $2 where id = $1", [
            late.id,
            at,
          ]),
      });
    } finally {
      await other.end();
      await q("alter table core.orders enable trigger orders_touch");
    }
  }
  type Race = {
    c: Company;
    draft: string;
    late: string;
    other: pg.Client;
    deliver: (at: string) => Promise<unknown>;
  };

  it("T22 FIN-02: the order holds the draft at 23:59 Tunis on the last day: the issue after midnight waits and bills both lines", async () => {
    await race("Societe Lambda", "2026-03", async ({ draft, other, deliver }) => {
      await deliver("2026-03-31T22:59:00Z");
      await other.query("set constraints all immediate"); // the line is written, the draft locked, nothing committed
      clock = new Date("2026-03-31T23:00:30Z"); // 00:00:30 on 1 April in Tunis
      let answered = false;
      const issuing = post(`/v1/invoice-drafts/${draft}/issue`, accountant.cookie).then((r) => {
        answered = true;
        return r;
      });
      await waitingOnLock("%issue_invoice_draft%");
      expect(answered).toBe(false);
      await other.query("commit");
      const issued = await issuing;
      expect(issued.statusCode).toBe(200);
      expect(issued.json().lines).toHaveLength(2);
      expect(issued.json().net_millimes).toBe(20000);
    });
  });

  it("T22 FIN-02: the issue commits first: the late line goes to the next month's draft, open, and the order stays ended", async () => {
    await race("Societe Mu", "2026-02", async ({ c, draft, late, other, deliver }) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let held!: () => void;
      const issuedNotCommitted = new Promise<void>((resolve) => (held = resolve));
      const issuing = appDb.withActor(
        { userId: accountant.id, accountId: accountant.id, role: "accountant" } as never,
        async (tx) => {
          await tx.execute(
            sql`select gestion.issue_invoice_draft(${draft}::uuid, '2026-02-28T23:00:30Z')`,
          );
          held();
          await gate;
        },
      );
      await issuedNotCommitted;
      await deliver("2026-02-28T22:59:00Z");
      const ending = other.query("commit");
      await waitingOnLock("commit");
      release();
      await Promise.all([issuing, ending]);
      const drafts = await draftsOf(c.company);
      expect(drafts.map((d) => [d.period, d.status])).toEqual([
        ["2026-02", "issued"],
        ["2026-03", "open"],
      ]);
      expect((await linesOf(drafts[0]!.id)).map((l) => l.order_id)).not.toContain(late);
      expect((await linesOf(drafts[1]!.id)).map((l) => l.order_id)).toEqual([late]);
      expect((await rows("select status from core.orders where id = $1", [late]))[0]!.status).toBe(
        "delivered",
      );
    });
  });
});

describe("FIN-02 R207: the surcharge names on a monthly invoice", () => {
  it("FIN-02 R207: the freight line of an order with night and rain names them, the other one none", async () => {
    const c = await company("Societe Majoration");
    const night = await order(c, {
      surcharges: [
        { code: "night", millimes: 700, ceiling_millimes: 700 },
        { code: "rain", millimes: 1500, ceiling_millimes: 1500 },
      ],
    });
    const plain = await order(c);
    await end(night.id, "2026-08-10T10:00:00Z");
    await end(plain.id, "2026-08-11T10:00:00Z");
    clock = new Date("2026-09-02T09:00:00Z");
    const [draft] = await draftsOf(c.company);
    const issued = await post(`/v1/invoice-drafts/${draft!.id}/issue`, accountant.cookie);
    expect(issued.statusCode, issued.body).toBe(200);
    expect(
      issued.json().lines.map((l: any) => [l.tracking_number, l.net_millimes, l.surcharges]),
    ).toEqual([
      [
        night.tracking,
        12_200,
        [
          { code: "night", millimes: 700 },
          { code: "rain", millimes: 1500 },
        ],
      ],
      [plain.tracking, 10_000, []],
    ]);
  });
});

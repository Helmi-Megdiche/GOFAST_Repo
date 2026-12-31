import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { InvoiceDocumentsRepo } from "../invoices/documents.repo.ts";
import { FakeTtn } from "../invoices/ttn/fake-ttn.ts";
import { runTtnOutbox } from "../invoices/ttn/run-ttn.ts";
import { UnsignedSigner } from "../invoices/ttn/signer.ts";
import { invoicesOptions } from "../invoices/wiring.ts";
import { paymentsOptions } from "../payments/wiring.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { account, asApp } from "./cash-seed.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// INV7 (ESP-05): the PDF routes over HTTP, against a real database and Redis. What the documents say is in invoices/documents/*.test.ts.
// Scenario IDs: DR25 (who reads), EX09 (another's is 404), R608 (the receipt's payments), R603 (only an issued credit note is a document).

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
  const merged = mergeOptions(auth, invoicesOptions({ db: appDb }), paymentsOptions({ db: appDb }));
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
const post = (url: string, body: unknown, cookie: string) =>
  app.inject({
    method: "POST",
    url,
    remoteAddress: "10.34.0.1",
    ...(body === undefined ? {} : { payload: body as object }),
    headers: { cookie: `session=${cookie}`, origin: ORIGIN, "idempotency-key": randomUUID() },
  });

let sc: Who; // customer service
let ops: Who;
let cpt: Who;
beforeAll(async () => {
  sc = await person("customer_service");
  ops = await person("operations");
  cpt = await person("accountant");
});

const expectPdf = (r: Awaited<ReturnType<typeof get>>, fileName: RegExp) => {
  expect(r.statusCode, r.body.slice(0, 300)).toBe(200);
  expect(r.headers["content-type"]).toBe("application/pdf");
  expect(r.headers["content-disposition"]).toMatch(fileName);
  expect(r.headers["cache-control"]).toBe("no-store");
  expect(r.rawPayload.subarray(0, 5).toString()).toBe("%PDF-");
};
const error = (r: Awaited<ReturnType<typeof get>>) => {
  const rest = { ...r.json().error, trace_id: undefined };
  return [r.statusCode, rest];
};
const NAME = /^attachment; filename="FAC-2026-\d{7}\.pdf"$/;
const RECEIPT = /^attachment; filename="receipt-FAC-2026-\d{7}\.pdf"$/;

const pay = (invoice: string) =>
  post(
    "/v1/payments",
    {
      invoice_id: invoice,
      amount_millimes: 1000,
      method: "transfer",
      reference: "VIR-FAKE-1",
      paid_on: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10),
    },
    cpt.cookie,
  );

describe("ESP-05 EX09: the invoice PDF", () => {
  it("ESP-05: a customer downloads their own invoice, in French by default and in Arabic", async () => {
    const c = await customer();
    const m = await merchant();
    for (const w of [c, m]) {
      const inv = await invoice(w, "2026-12-02T09:00:00Z");
      expectPdf(await get(`/v1/invoices/${inv}/pdf`, w.cookie), NAME);
      const arabic = await get(`/v1/invoices/${inv}/pdf?lang=ar`, w.cookie);
      expectPdf(arabic, NAME);
      expect(arabic.rawPayload.toString("latin1")).toContain("NotoSansArabic");
      const unknown = await get(`/v1/invoices/${inv}/pdf?lang=xx`, w.cookie);
      expect(unknown.statusCode).toBe(400);
    }
  });

  it("EX09: another customer's invoice, receipt and unknown ids give the same 404", async () => {
    const a = await customer();
    const b = await customer();
    const inv = await invoice(a, "2026-12-02T09:00:00Z");
    expect((await pay(inv)).statusCode).toBe(201);
    for (const path of ["pdf", "receipt"]) {
      const other = await get(`/v1/invoices/${inv}/${path}`, b.cookie);
      const unknown = await get(`/v1/invoices/${randomUUID()}/${path}`, b.cookie);
      expect(other.statusCode).toBe(404);
      expect(error(other)).toEqual(error(unknown));
    }
  });

  it("DR25 DR26: the finance roles download the invoice, only the accountant the receipt; the other roles get 403, no session 401", async () => {
    const c = await customer();
    const inv = await invoice(c, "2026-12-02T09:00:00Z");
    expect((await pay(inv)).statusCode).toBe(201);
    for (const role of STAFF) {
      const w = await person(role);
      expectPdf(await get(`/v1/invoices/${inv}/pdf`, w.cookie), NAME);
      const receipt = await get(`/v1/invoices/${inv}/receipt`, w.cookie);
      if (role === "accountant") expectPdf(receipt, RECEIPT);
      else expect(receipt.statusCode, role).toBe(403);
    }
    for (const role of REFUSED) {
      const w = await person(role);
      for (const path of ["pdf", "receipt"])
        expect((await get(`/v1/invoices/${inv}/${path}`, w.cookie)).statusCode, role).toBe(403);
    }
    expect((await get(`/v1/invoices/${inv}/pdf`)).statusCode).toBe(401);
  });
});

describe("ESP-05 R608: the receipt", () => {
  it("R608: 409 noPayment before any payment, 200 after one, 409 again once it is canceled", async () => {
    const c = await customer();
    const inv = await invoice(c, "2026-12-03T09:00:00Z");
    const none = [409, "STATE_CONFLICT", [{ name: "status", reason: "noPayment" }]];
    const seen = async () => {
      const r = await get(`/v1/invoices/${inv}/receipt`, c.cookie);
      return [r.statusCode, r.json().error.code, r.json().error.fields];
    };
    expect(await seen()).toEqual(none);
    const made = await pay(inv);
    expect(made.statusCode, made.body).toBe(201);
    expectPdf(await get(`/v1/invoices/${inv}/receipt`, c.cookie), RECEIPT);
    expectPdf(await get(`/v1/invoices/${inv}/receipt?lang=ar`, c.cookie), RECEIPT);
    const canceled = await post(
      `/v1/payments/${made.json().id}/cancel`,
      { reason: "Erreur de saisie" },
      cpt.cookie,
    );
    expect(canceled.statusCode, canceled.body).toBe(200);
    expect(await seen()).toEqual(none);
  });
});

describe("ESP-05 R603: the credit note PDF", () => {
  it("R603 EX09: proposed and approved are 404 for everyone (and invisible to the customer in the table, 0070); issued is 200 for its customer and the staff, 404 for another customer", async () => {
    const a = await customer();
    const b = await customer();
    const inv = await invoice(a, "2026-12-04T09:00:00Z");
    const proposed = await post(
      "/v1/credit-notes",
      { invoice_id: inv, total_millimes: 500, reason: "erreur de tarif" },
      sc.cookie,
    );
    expect(proposed.statusCode, proposed.body).toBe(201);
    const id = proposed.json().id as string;
    const status = async (w: Who) => (await get(`/v1/credit-notes/${id}/pdf`, w.cookie)).statusCode;
    // 0070 itself (the repo filters on status too): the customer's own row is visible once issued only, never another customer's.
    const rows = async (w: Who) =>
      (
        await asApp(
          testDb,
          { user: w.id, role: "individual" },
          "select id from gestion.credit_notes where id = $1",
          [id],
        )
      ).length;
    const notYet = async () => {
      for (const w of [a, b, sc, cpt]) expect(await status(w)).toBe(404);
      expect(await rows(a)).toBe(0);
      expect(await rows(b)).toBe(0);
    };
    await notYet();
    expect((await post(`/v1/credit-notes/${id}/approve`, undefined, ops.cookie)).statusCode).toBe(
      200,
    );
    await notYet();
    expect((await post(`/v1/credit-notes/${id}/issue`, undefined, cpt.cookie)).statusCode).toBe(
      200,
    );
    expect(await rows(a)).toBe(1);
    expect(await rows(b)).toBe(0);
    const name = /^attachment; filename="AV-\d{4}-\d{7}\.pdf"$/;
    for (const w of [a, sc, ops, cpt])
      expectPdf(await get(`/v1/credit-notes/${id}/pdf`, w.cookie), name);
    expectPdf(await get(`/v1/credit-notes/${id}/pdf?lang=ar`, a.cookie), name);
    // ESP-05: the invoice's PDF lists it, read under the customer's own rights
    const listed = await new InvoiceDocumentsRepo(appDb).issuedCreditNotesOf(
      { userId: a.id, accountId: a.id, role: "individual" },
      inv,
    );
    expect(listed.map((n) => n.total_millimes)).toEqual([500]);
    expect((await get(`/v1/invoices/${inv}/pdf?lang=ar`, a.cookie)).statusCode).toBe(200);
    const other = await get(`/v1/credit-notes/${id}/pdf`, b.cookie);
    expect(other.statusCode).toBe(404);
    expect(error(other)).toEqual(
      error(await get(`/v1/credit-notes/${randomUUID()}/pdf`, b.cookie)),
    );
  });

  it("R604 the data of an accepted credit note's PDF carries its El Fatoora state", async () => {
    const a = await customer();
    const inv = await invoice(a, "2026-12-05T09:00:00Z");
    const proposed = await post(
      "/v1/credit-notes",
      { invoice_id: inv, total_millimes: 500, reason: "erreur de tarif" },
      sc.cookie,
    );
    const id = proposed.json().id as string;
    await post(`/v1/credit-notes/${id}/approve`, undefined, ops.cookie);
    expect((await post(`/v1/credit-notes/${id}/issue`, undefined, cpt.cookie)).statusCode).toBe(
      200,
    );
    const worker = new Db(testDb.url("fastgo_worker"), 1);
    try {
      const ttn = new FakeTtn();
      // the invoices first, then the credit notes of the accepted ones
      for (let pass = 0; pass < 2; pass++)
        await runTtnOutbox(worker, ttn, new UnsignedSigner(), {
          sendFrom: new Date("2020-01-01T00:00:00Z"),
          sellerTaxId: "0000000AAA000",
          now: () => new Date(Date.now() + 60_000),
          limit: 100,
        });
    } finally {
      await worker.close();
    }
    const reader = { accountId: a.id, userId: a.id, role: "individual" as const };
    const data = await new InvoiceDocumentsRepo(appDb).issuedCreditNote(reader, id);
    expect(data?.el_fatoora).toMatchObject({
      status: "accepted",
      ttn_reference: expect.stringMatching(/^TTN-FAKE-/),
      qr_payload: expect.stringContaining(data!.number),
    });
  });
});

/* eslint-disable @typescript-eslint/no-explicit-any */
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountingOptions } from "../accounting/wiring.ts";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { account, individual, seedOrder } from "./cash-seed.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// INV6 (FIN-09, DR26): the accountant export over HTTP, against a real database and Redis. One CSV per kind and period (days in Africa/Tunis).
// Each test uses its own year, so the records of one test never fall in the period of another.

const ORIGIN = "https://gofast.example";
const OTHERS = [
  "management",
  "operations",
  "customer_service",
  "admin",
  "agent",
  "logistics",
  "cashier",
  "driver",
  "individual",
  "merchant",
] as const;
const BOM = "\uFEFF";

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
  const merged = mergeOptions(auth, accountingOptions({ db: appDb }));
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

type Answer = {
  statusCode: number;
  body: string;
  headers: Record<string, string | undefined>;
  json: () => any;
};
const get = (url: string, cookie?: string) =>
  app.inject({
    method: "GET",
    url,
    remoteAddress: "10.36.0.1",
    headers: cookie ? { cookie: `session=${cookie}`, origin: ORIGIN } : {},
  }) as unknown as Promise<Answer>;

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
              [id, crypto.randomUUID().replace(/-/g, "").padEnd(43, "A")],
            )
          ).rows[0].id as string,
          bearer: false,
        }
      : undefined;
  return new SessionStore(redis).create(id, !customer, validFrom, driver);
}
type Who = { id: string; cookie: string };
async function person(role: string): Promise<Who> {
  const id = await account(testDb, role);
  if (role === "merchant") {
    const company = (
      await q(
        `insert into core.companies (legal_name, tax_number) values ('Societe Fictive', 'TN-FAKE-78') returning id`,
      )
    ).rows[0].id as string;
    await q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
      [company, id],
    );
  }
  return { id, cookie: await signIn(id, role) };
}

let accountant: Who;
let staff: { cs: string; ops: string };
let priv: Awaited<ReturnType<typeof individual>>;
let buyer: string;
beforeAll(async () => {
  accountant = await person("accountant");
  staff = {
    cs: await account(testDb, "customer_service"),
    ops: await account(testDb, "operations"),
  };
  priv = await individual(testDb);
  buyer = (await q("select full_name from core.accounts where id = $1", [priv.owner])).rows[0]
    .full_name as string;
});

/** An invoice of the individual issued at `at` (an instant the database clock cannot give): the order ends without its trigger, then issue. */
async function invoiceAt(at: string, total = 5000): Promise<{ id: string; number: string }> {
  const order = await seedOrder(testDb, {} as never, priv, { segment: "b2c", total });
  await q("begin");
  try {
    await q("set local session_replication_role = replica");
    await q("update core.orders set status = 'delivered' where id = $1", [order.id]);
    await q("commit");
  } catch (e) {
    await q("rollback");
    throw e;
  }
  const id = (await q("select gestion.issue_invoice($1, $2::timestamptz) as id", [order.id, at]))
    .rows[0].id as string;
  const number = (await q("select number from gestion.invoices where id = $1", [id])).rows[0]
    .number as string;
  return { id, number };
}
/** Rows written as a fixture, past the guards (replica role): the export only reads them. */
async function asFixture(text: string, values: unknown[]): Promise<any[]> {
  await q("begin");
  try {
    await q("set local session_replication_role = replica");
    const rows = (await q(text, values)).rows;
    await q("commit");
    return rows;
  } catch (e) {
    await q("rollback");
    throw e;
  }
}
let creditSeq = 0;
async function creditNote(
  invoice: string,
  year: number,
  status: "proposed" | "issued",
  issuedAt: string,
  reason = "erreur de tarif",
): Promise<{ id: string; number: string | null }> {
  creditSeq += 1;
  const number = status === "issued" ? `AV-${year}-${String(creditSeq).padStart(7, "0")}` : null;
  const [row] = await asFixture(
    `insert into gestion.credit_notes (number, invoice_id, total_millimes, reason, status, proposed_by, proposed_at,
                                       approved_by, approved_at, issued_by, issued_at)
     values ($1, $2, 1000, $3, $4, $5, $6::timestamptz - interval '2 days',
             case when $4 = 'issued' then $7::uuid end, case when $4 = 'issued' then $6::timestamptz - interval '1 day' end,
             case when $4 = 'issued' then $8::uuid end, case when $4 = 'issued' then $6::timestamptz end)
     returning id`,
    [number, invoice, reason, status, staff.cs, issuedAt, staff.ops, accountant.id],
  );
  return { id: row.id as string, number };
}
async function payment(
  invoice: string,
  over: {
    paidOn: string;
    reference?: string;
    amount?: number;
    canceledAt?: string;
    reason?: string;
  },
): Promise<void> {
  await asFixture(
    `insert into gestion.payments (invoice_id, amount_millimes, method, reference, paid_on, source, entered_by, entered_at,
                                   canceled_at, canceled_by, cancel_reason)
     values ($1, $2, 'transfer', $3, $4::date, 'manual', $5, $4::date + time '10:00', $6::timestamptz,
             case when $6::timestamptz is null then null else $5::uuid end, $7)`,
    [
      invoice,
      over.amount ?? 2000,
      over.reference ?? "VIR-FAKE-1",
      over.paidOn,
      accountant.id,
      over.canceledAt ?? null,
      over.canceledAt ? (over.reason ?? "Erreur de saisie") : null,
    ],
  );
}

/** The file as rows of cells (RFC 4180, the quoting the tests use: commas and doubled quotes inside quotes). */
const parse = (body: string): string[][] => {
  expect(body.startsWith(BOM)).toBe(true);
  expect(body.endsWith("\r\n")).toBe(true);
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const text = body.slice(1);
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r" && text[i + 1] === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      i++;
    } else cell += ch;
  }
  return rows;
};
const exportOf = (kind: string, from: string, to: string, cookie = accountant.cookie) =>
  get(`/v1/accounting-export?kind=${kind}&from=${from}&to=${to}`, cookie);
/** The records of the file as objects, keyed by the header row. */
const recordsOf = (body: string): Record<string, string>[] => {
  const [header, ...rows] = parse(body);
  return rows.map((r) => Object.fromEntries(header!.map((h, i) => [h, r[i] ?? ""])));
};

describe("FIN-09 DR26: the accountant export", () => {
  it("DR26 FIN-09 only the accountant exports; every other role 403, no session 401", async () => {
    for (const kind of ["invoices", "creditNotes", "payments", "refunds"]) {
      const ok = await exportOf(kind, "2026-12-01", "2026-12-31");
      expect([kind, ok.statusCode]).toEqual([kind, 200]);
      expect(ok.headers["content-type"]).toBe("text/csv; charset=utf-8");
    }
    for (const role of OTHERS) {
      const who = await person(role);
      const res = await exportOf("payments", "2026-12-01", "2026-12-31", who.cookie);
      expect([role, res.statusCode]).toEqual([role, 403]);
      expect(res.json().error.code).toBe("ACCESS_DENIED");
    }
    expect(
      (await get("/v1/accounting-export?kind=invoices&from=2026-12-01&to=2026-12-31")).statusCode,
    ).toBe(401);
  });

  it("FIN-09 invoices of the period by Tunis issue day, oldest first; VAT and stamp copied (empty while null); the file is RFC 4180 with a BOM", async () => {
    // 2023-03-31 23:30 UTC is 1 April 00:30 in Tunis (UTC+1): it belongs to April, not March.
    const a = await invoiceAt("2023-04-10T09:00:00Z", 7000);
    const b = await invoiceAt("2023-03-31T23:30:00Z", 5000);
    const outside = await invoiceAt("2023-03-31T22:30:00Z");
    const res = await exportOf("invoices", "2023-04-01", "2023-04-30");
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-disposition"]).toBe(
      'attachment; filename="gofast-invoices-2023-04-01-2023-04-30.csv"',
    );
    expect(res.headers["cache-control"]).toBe("no-store");
    const [header] = parse(res.body);
    expect(header).toEqual([
      "number",
      "issued_on",
      "buyer_name",
      "buyer_tax_number",
      "net_millimes",
      "vat_millimes",
      "stamp_millimes",
      "total_millimes",
      "due_millimes",
      "status",
      "el_fatoora_status",
      "ttn_reference",
    ]);
    const records = recordsOf(res.body);
    expect(records.map((r) => r.number)).toEqual([b.number, a.number]);
    expect(records.map((r) => r.number)).not.toContain(outside.number);
    expect(records[0]).toMatchObject({
      issued_on: "2023-04-01",
      buyer_name: buyer,
      net_millimes: "5000",
      vat_millimes: "",
      stamp_millimes: "",
      total_millimes: "5000",
      due_millimes: "5000",
      status: "unpaid",
    });
    // The columns are the stored invoice's, copied: nothing is computed by the export.
    const stored = (
      await q(
        "select net_millimes, total_millimes, due_millimes, status from gestion.invoices where id = $1",
        [a.id],
      )
    ).rows[0];
    expect(records[1]).toMatchObject({
      net_millimes: String(stored.net_millimes),
      total_millimes: String(stored.total_millimes),
      due_millimes: String(stored.due_millimes),
      status: stored.status,
    });
    expect(["queued", "notSent", "accepted", "rejected"]).toContain(records[1]!.el_fatoora_status);
    // The March file has the invoice of 31 March 23:30 Tunis and not the one of 1 April.
    const march = recordsOf((await exportOf("invoices", "2023-03-01", "2023-03-31")).body);
    expect(march.map((r) => r.number)).toEqual([outside.number]);
  });

  it("FIN-09 VAT, stamp and the El Fatoora columns are the stored values, copied; `sending` reads `queued`", async () => {
    const accepted = await invoiceAt("2019-02-04T09:00:00Z", 6000);
    const sending = await invoiceAt("2019-02-05T09:00:00Z", 6000);
    // Fixture values, never the platform's (no VAT or stamp value exists before the accountant answers): the export must copy them.
    await asFixture(
      "update gestion.invoices set vat_millimes = 1140, stamp_millimes = 1000, total_millimes = net_millimes + 2140, due_millimes = net_millimes + 2140 where id = $1",
      [accepted.id],
    );
    const ttn = `insert into gestion.ttn_submissions (invoice_id, status, next_attempt_at, ttn_reference, qr_payload, accepted_at, lease_until)
                 values ($1, $2, now(), $3, $4, $5::timestamptz, $6::timestamptz)
                 on conflict (invoice_id) do update set status = excluded.status, ttn_reference = excluded.ttn_reference,
                   qr_payload = excluded.qr_payload, accepted_at = excluded.accepted_at, lease_until = excluded.lease_until`;
    await asFixture(ttn, [
      accepted.id,
      "accepted",
      "TTN-FAKE-0042",
      "QR-FAKE",
      "2019-02-04T10:00:00Z",
      null,
    ]);
    await asFixture(ttn, [sending.id, "sending", null, null, null, "2019-02-05T10:00:00Z"]);
    const rows = recordsOf((await exportOf("invoices", "2019-02-01", "2019-02-28")).body);
    expect(
      rows.map((r) => [
        r.number,
        r.vat_millimes,
        r.stamp_millimes,
        r.el_fatoora_status,
        r.ttn_reference,
      ]),
    ).toEqual([
      [accepted.number, "1140", "1000", "accepted", "TTN-FAKE-0042"],
      [sending.number, "", "", "queued", ""],
    ]);
  });

  it("FIN-09 the last day of the period ends at midnight in Tunis; a cancel counts on its Tunis day", async () => {
    // 30 Apr 22:59 UTC is 23:59 in Tunis (in April); 23:00 UTC is 1 May 00:00 (out).
    const last = await invoiceAt("2018-04-30T22:59:00Z");
    const next = await invoiceAt("2018-04-30T23:00:00Z");
    const april = recordsOf((await exportOf("invoices", "2018-04-01", "2018-04-30")).body);
    expect(april.map((r) => r.number)).toEqual([last.number]);
    expect(april.map((r) => r.number)).not.toContain(next.number);
    // A payment of March canceled on 30 Apr 23:30 UTC (1 May in Tunis) is in May's file, not in April's.
    await payment(last.id, {
      paidOn: "2018-03-20",
      reference: "VIR-FAKE-3",
      canceledAt: "2018-04-30T23:30:00Z",
    });
    expect(recordsOf((await exportOf("payments", "2018-04-01", "2018-04-30")).body)).toEqual([]);
    expect(
      recordsOf((await exportOf("payments", "2018-05-01", "2018-05-31")).body).map(
        (r) => r.canceled_on,
      ),
    ).toEqual(["2018-05-01"]);
  });

  it("FIN-09 R603 credit notes: issued ones only, by Tunis issue day, with their invoice", async () => {
    const inv = await invoiceAt("2022-05-02T09:00:00Z");
    const issued = await creditNote(
      inv.id,
      2022,
      "issued",
      "2022-05-20T10:00:00Z",
      "Remise, geste",
    );
    await creditNote(inv.id, 2022, "proposed", "2022-05-21T10:00:00Z");
    const res = await exportOf("creditNotes", "2022-05-01", "2022-05-31");
    expect(res.statusCode).toBe(200);
    expect(parse(res.body)[0]).toEqual([
      "number",
      "issued_on",
      "invoice_number",
      "buyer_name",
      "total_millimes",
      "reason",
    ]);
    expect(recordsOf(res.body)).toEqual([
      {
        number: issued.number!,
        issued_on: "2022-05-20",
        invoice_number: inv.number,
        buyer_name: buyer,
        total_millimes: "1000",
        reason: "Remise, geste",
      },
    ]);
    // The comma is quoted in the raw file.
    expect(res.body).toContain('"Remise, geste"');
  });

  it("FIN-09 R608 payments by paid day; a canceled one also in the file of its cancel day, with its reason; formula guard", async () => {
    const inv = await invoiceAt("2021-06-01T09:00:00Z", 9000);
    await payment(inv.id, {
      paidOn: "2021-06-15",
      reference: "=HYPERLINK(1)",
      canceledAt: "2021-07-02T08:00:00Z",
      reason: 'Cheque "rejete"',
    });
    await payment(inv.id, { paidOn: "2021-06-20", reference: "VIR-FAKE-2", amount: 3000 });
    const june = await exportOf("payments", "2021-06-01", "2021-06-30");
    expect(june.statusCode).toBe(200);
    expect(parse(june.body)[0]).toEqual([
      "paid_on",
      "invoice_number",
      "buyer_name",
      "method",
      "reference",
      "source",
      "amount_millimes",
      "status",
      "canceled_on",
      "cancel_reason",
    ]);
    const rows = recordsOf(june.body);
    expect(rows).toEqual([
      {
        paid_on: "2021-06-15",
        invoice_number: inv.number,
        buyer_name: buyer,
        method: "transfer",
        // A cell that starts with = is prefixed with an apostrophe, so a spreadsheet never runs it.
        reference: "'=HYPERLINK(1)",
        source: "manual",
        amount_millimes: "2000",
        status: "canceled",
        canceled_on: "2021-07-02",
        cancel_reason: 'Cheque "rejete"',
      },
      expect.objectContaining({
        paid_on: "2021-06-20",
        amount_millimes: "3000",
        status: "valid",
        canceled_on: "",
        cancel_reason: "",
      }),
    ]);
    // The cancel of 2 July reaches the July file, though the payment was in June's.
    const july = recordsOf((await exportOf("payments", "2021-07-01", "2021-07-31")).body);
    expect(july.map((r) => [r.paid_on, r.status, r.canceled_on])).toEqual([
      ["2021-06-15", "canceled", "2021-07-02"],
    ]);
  });

  it("FIN-09 R606 refunds by refunded day, with their credit note and invoice", async () => {
    const inv = await invoiceAt("2020-08-03T09:00:00Z");
    const note = await creditNote(inv.id, 2020, "issued", "2020-08-10T10:00:00Z");
    await asFixture(
      `insert into gestion.refunds (credit_note_id, invoice_id, amount_millimes, method, reference, refunded_on, entered_by, entered_at)
       values ($1, $2, 1000, 'transfer', 'RMB-FAKE-1', '2020-08-12', $3, '2020-08-12T09:00:00Z')`,
      [note.id, inv.id, accountant.id],
    );
    const res = await exportOf("refunds", "2020-08-01", "2020-08-31");
    expect(res.statusCode).toBe(200);
    expect(recordsOf(res.body)).toEqual([
      {
        refunded_on: "2020-08-12",
        credit_note_number: note.number!,
        invoice_number: inv.number,
        buyer_name: buyer,
        method: "transfer",
        reference: "RMB-FAKE-1",
        amount_millimes: "1000",
      },
    ]);
    // A period with no record: the header row only.
    const empty = await exportOf("refunds", "2020-09-01", "2020-09-30");
    expect(parse(empty.body)).toHaveLength(1);
  });

  it("FIN-09 a bad query is 400 VALIDATION_FAILED and names the field", async () => {
    const cases: [string, string, string][] = [
      ["/v1/accounting-export?from=2026-01-01&to=2026-01-31", "kind", ""],
      ["/v1/accounting-export?kind=orders&from=2026-01-01&to=2026-01-31", "kind", ""],
      ["/v1/accounting-export?kind=invoices&to=2026-01-31", "from", ""],
      ["/v1/accounting-export?kind=invoices&from=2026-01-01&to=31-01-2026", "to", ""],
      ["/v1/accounting-export?kind=invoices&from=2026-02-30&to=2026-03-31", "from", ""],
      ["/v1/accounting-export?kind=invoices&from=2026-02-01&to=2026-01-31", "to", "invalid"],
      ["/v1/accounting-export?kind=invoices&from=2025-01-01&to=2026-01-02", "to", "tooLong"],
    ];
    for (const [url, name, reason] of cases) {
      const res = await get(url, accountant.cookie);
      expect([url, res.statusCode]).toEqual([url, 400]);
      const error = res.json().error;
      expect(error.code).toBe("VALIDATION_FAILED");
      const field = (error.fields as any[]).find((f: any) => f.name === name);
      expect([url, field?.name]).toEqual([url, name]);
      if (reason) expect([url, field?.reason]).toEqual([url, reason]);
    }
    // 366 days, both ends included (a leap year), is accepted.
    expect((await exportOf("invoices", "2024-01-01", "2024-12-31")).statusCode).toBe(200);
  });
});

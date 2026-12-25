/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { bankOptions } from "../bank/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { paymentsOptions } from "../payments/wiring.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { account, asApp, codeOf, individual, seedOrder } from "./cash-seed.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// FIN-11 (YB2): the bank statements of the accountant over HTTP, against a real database and Redis (migration 0176). Scenario IDs: FIN-11,
// DR26, R202. Fake data only; no test depends on the hour of the day.

const ORIGIN = "https://gofast.example";
/** The API clock of the run (RV-08). */
const NOW = new Date("2026-12-10T09:00:00Z");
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
];

type Json = Record<string, any>;
let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);

type Who = { id: string; cookie: string };
let accountant: Who;
let priv: Awaited<ReturnType<typeof individual>>;

async function person(role: string): Promise<Who> {
  const id = await account(testDb, role);
  if (role === "merchant") {
    const company = (
      await q(
        `insert into core.companies (legal_name, tax_number) values ('Societe Fictive', 'TN-FAKE-77') returning id`,
      )
    ).rows[0].id as string;
    await q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
      [company, id],
    );
  }
  const validFrom = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
  const customer = role === "individual" || role === "merchant";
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
  return { id, cookie: await new SessionStore(redis).create(id, !customer, validFrom, driver) };
}

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(
    auth,
    paymentsOptions({ db: appDb, now: () => NOW }),
    bankOptions({ db: appDb, now: () => NOW }),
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
  accountant = await person("accountant");
  priv = await individual(testDb);
}, 240_000);
afterAll(async () => {
  await app?.close();
  await appDb?.close();
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
});

// ---- the calls -------------------------------------------------------------------------------------------------------------------------

type Res = { statusCode: number; json: () => Json; body: string };
const call = (
  method: "GET" | "POST" | "DELETE",
  url: string,
  cookie: string | undefined = accountant.cookie,
  body?: unknown,
  key?: string,
) =>
  app.inject({
    method,
    url,
    remoteAddress: "10.34.0.2",
    ...(body === undefined ? {} : { payload: body as object }),
    headers: {
      ...(cookie ? { cookie: `session=${cookie}`, origin: ORIGIN } : {}),
      ...(method === "POST" ? { "idempotency-key": key ?? randomUUID() } : {}),
    },
  }) as unknown as Promise<Res>;
const get = (url: string) => call("GET", url);
const post = (url: string, body?: unknown) => call("POST", url, accountant.cookie, body);
const del = (id: string) => call("DELETE", `/v1/bank-statements/${id}`);
const refusal = (res: Res) => [res.statusCode, res.json().error?.fields];

const COLUMNS = {
  delimiter: ";",
  first_row: 2,
  date: 0,
  date_format: "dmy",
  decimal: ",",
  label: 1,
  reference: 2,
  amount: { kind: "signed", column: 3 },
};
type Row = [day: string, label: string, reference: string, millimes: number];
const money = (m: number) =>
  `${m < 0 ? "-" : ""}${Math.floor(Math.abs(m) / 1000)},${String(Math.abs(m) % 1000).padStart(3, "0")}`;
const dmy = (day: string) => day.split("-").reverse().join("/");
/** A file of rows. `title` makes two files of the same rows two different texts. */
const csv = (rows: Row[], title = "Date;Libellé;Référence;Montant") =>
  [title, ...rows.map(([d, l, r, m]) => `${dmy(d)};${l};${r};${money(m)}`)].join("\n");
let names = 0;
const newAccount = () => `Compte test ${++names}`;
let amounts = 0;
/** An amount no other test uses, so the payments of one test are never the candidates of another. */
const newAmount = () => 1_000_000 + ++amounts * 1_111;

const importBody = (content: string, acc: string, over: Json = {}) => ({
  account: acc,
  file_name: "releve.csv",
  content,
  columns: COLUMNS,
  ...over,
});
const importFile = (content: string, acc = newAccount(), over: Json = {}) =>
  post("/v1/bank-statements", importBody(content, acc, over));
async function imported(rows: Row[], acc = newAccount(), title?: string): Promise<Json> {
  const res = await importFile(csv(rows, title ?? `Releve ${randomUUID()}`), acc);
  expect(res.statusCode, res.body).toBe(201);
  return res.json();
}
const linesOf = async (statement: string): Promise<Json[]> => {
  const res = await get(`/v1/bank-lines?statement_id=${statement}&limit=100`);
  expect(res.statusCode, res.body).toBe(200);
  return res.json().items;
};
const lineBy = async (statement: string, millimes: number): Promise<Json> =>
  (await linesOf(statement)).find((l) => l.amount_millimes === millimes)!;

/** An invoice of the individual, due `total`, made by the real trigger of 0063. */
async function invoiceDue(total: number): Promise<string> {
  const order = await seedOrder(testDb, {} as never, priv, { segment: "b2c", total });
  await q("update core.orders set status = 'delivered' where id = $1", [order.id]);
  return (await q("select id from gestion.invoices where source_order_id = $1", [order.id])).rows[0]
    .id as string;
}
/** A payment entered by the accountant through the API (R608). */
async function paid(millimes: number, over: Json = {}): Promise<string> {
  const res = await post("/v1/payments", {
    invoice_id: await invoiceDue(millimes),
    amount_millimes: millimes,
    method: "transfer",
    reference: `VIR-TEST-${randomUUID().slice(0, 8)}`,
    paid_on: "2026-12-09",
    ...over,
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id as string;
}
const cancel = async (payment: string) => {
  const res = await post(`/v1/payments/${payment}/cancel`, { reason: "Saisie erronée" });
  expect(res.statusCode, res.body).toBe(200);
};
const match = (line: string, payment_ids: string[]) =>
  post(`/v1/bank-lines/${line}/match`, { payment_ids });
const auditOf = async (entityId: string) =>
  (
    await q(
      "select action, details from gestion.audit_events where entity_id = $1 order by at, action",
      [entityId],
    )
  ).rows as { action: string; details: Json }[];

// ---- the rules -------------------------------------------------------------------------------------------------------------------------

describe("FIN-11: the import", () => {
  it("FIN-11 the same file imported twice creates no double", async () => {
    const content = csv([["2026-12-01", "VIREMENT CLIENT UN", "REF1", newAmount()]], "Fichier un");
    const acc = newAccount();
    const first = await importFile(content, acc);
    expect(first.statusCode, first.body).toBe(201);
    expect(first.json()).toMatchObject({
      account: acc,
      line_count: 1,
      known_count: 0,
      look_alike_count: 0,
      matched_count: 0,
      removable: true,
      imported_by_name: expect.stringContaining("Test accountant"),
      imported_at: NOW.toISOString(),
      first_day: "2026-12-01",
      last_day: "2026-12-01",
    });
    // R-C: the same text, on the same account, on another one, or read with other columns.
    for (const again of [
      await importFile(content, acc),
      await importFile(content, newAccount()),
      await importFile(content, acc, { columns: { ...COLUMNS, reference: null } }),
    ])
      expect(refusal(again)).toEqual([409, [{ name: "file", reason: "alreadyImported" }]]);
    expect(await linesOf(first.json().id)).toHaveLength(1);
    expect(Number((await get("/v1/bank-lines")).json().counts.to_match)).toBe(1);
    expect((await get("/v1/bank-statements")).json().items).toHaveLength(1);
  });

  it("FIN-11 R-C two imports of one file at once: one passes, one is alreadyImported", async () => {
    const content = csv(
      Array.from({ length: 50 }, (_, i): Row => ["2026-12-02", `LIGNE ${i}`, "", newAmount()]),
      "Fichier concurrent",
    );
    const res = await Promise.all([1, 2, 3, 4].map(() => importFile(content, newAccount())));
    expect(res.map((r) => r.statusCode).sort()).toEqual([201, 409, 409, 409]);
    const made = res.find((r) => r.statusCode === 201)!.json();
    expect(made.line_count).toBe(50);
    expect(
      Number(
        (await q("select count(*) as n from gestion.bank_lines where label like 'LIGNE %'")).rows[0]
          .n,
      ),
    ).toBe(50);
  });

  it("FIN-11 R-D an overlapping file adds only the new lines; the account is compared without case or double spaces", async () => {
    const a: Row = ["2026-12-03", "VIR A", "R-A", newAmount()];
    const b: Row = ["2026-12-04", "VIR B", "R-B", newAmount()];
    const c: Row = ["2026-12-05", "VIR C", "", newAmount()];
    const acc = `Banque  Test ${++names}`;
    const first = await imported([a, b], acc);
    // the same two lines written otherwise (case, punctuation) are the same lines
    const second = await imported(
      [["2026-12-04", "vir-b", "r b", b[3]], c],
      `  banque test ${names}`,
    );
    expect(second).toMatchObject({
      account: first.account,
      line_count: 1,
      known_count: 1,
      // the file's row 2 (row 1 is the title) was taken as already known
      known_rows: [2],
      look_alike_count: 0,
      first_day: "2026-12-04",
      last_day: "2026-12-05",
    });
    expect((await linesOf(second.id)).map((l) => l.label)).toEqual(["VIR C"]);
    // another account has its own lines
    expect(await imported([a, b])).toMatchObject({ line_count: 2, known_count: 0 });
    const filtered = await get(
      `/v1/bank-lines?account=${encodeURIComponent(`BANQUE TEST ${names - 1}`)}`,
    );
    expect(filtered.json().items).toHaveLength(3);
  });

  it("FIN-11 R-D two identical lines of one file are both kept, and known by their occurrence", async () => {
    const twin: Row = ["2026-12-03", "FRAIS IDENTIQUES", "", -newAmount()];
    const acc = newAccount();
    expect(await imported([twin, twin], acc)).toMatchObject({ line_count: 2, known_count: 0 });
    expect(await imported([twin, twin, twin], acc)).toMatchObject({
      line_count: 1,
      known_count: 2,
      known_rows: [2, 3],
    });
  });

  it("FIN-11 R-E the same file read with other columns is added and counted as look-alike", async () => {
    const amount = newAmount();
    const acc = newAccount();
    const content = (title: string) =>
      `${title}\n01/12/2026;VIREMENT RECU;R-1;${money(amount)};AGENCE CENTRE`;
    const first = await importFile(content("x1"), acc);
    expect(first.statusCode, first.body).toBe(201);
    const second = await importFile(content("x2"), acc, {
      columns: { ...COLUMNS, label: 4 },
    });
    expect(second.json()).toMatchObject({ line_count: 1, known_count: 0, look_alike_count: 1 });
  });

  it("FIN-11 R-E the same line under another account name is added and counted as look-alike", async () => {
    const a: Row = ["2026-12-06", "VIR COMPTE AUTRE", "R-77", newAmount()];
    const b: Row = ["2026-12-06", "AUTRE TEXTE", "", a[3]];
    const first = await imported([a]);
    expect(first.look_alike_count).toBe(0);
    // another account: the same day, amount and text are suspect; another text there is that account's own line
    expect(await imported([a, b])).toMatchObject({ line_count: 2, look_alike_count: 1 });
    // a removed statement is not compared
    const acc = newAccount();
    const c: Row = ["2026-12-07", "VIR RETIRE", "", newAmount()];
    const removed = await imported([c], acc);
    expect((await del(removed.id)).statusCode).toBe(204);
    expect((await imported([c])).look_alike_count).toBe(0);
  });

  it("FIN-11 refusals: bad columns, a column beyond the file, no readable line, too many lines; nothing is written", async () => {
    const before = (await q("select count(*) as n from gestion.bank_statements")).rows[0].n;
    const content = csv([["2026-12-01", "X", "Y", 1000]], "refus");
    for (const [columns, name] of [
      [{ ...COLUMNS, date: 4 }, "columns.date"],
      [{ ...COLUMNS, label: 9 }, "columns.label"],
      [{ ...COLUMNS, reference: 4 }, "columns.reference"],
      [{ ...COLUMNS, amount: { kind: "signed", column: 4 } }, "columns.amount.column"],
      [{ ...COLUMNS, amount: { kind: "split", debit: 3, credit: 4 } }, "columns.amount.credit"],
      [{ ...COLUMNS, amount: { kind: "split", debit: 4, credit: 3 } }, "columns.amount.debit"],
      [
        { ...COLUMNS, amount: { kind: "direction", column: 3, direction: 4 } },
        "columns.amount.direction",
      ],
    ] as const)
      expect(refusal(await importFile(content, newAccount(), { columns }))).toEqual([
        400,
        [{ name, reason: "invalid" }],
      ]);
    for (const empty of ["", "Date;Libellé;Référence;Montant", "t\nrien;du;tout;ici"])
      expect(refusal(await importFile(empty))).toEqual([400, [{ name: "file", reason: "empty" }]]);
    // 4 999 lines read and 2 rows skipped are 5 001
    const many = "t\n" + "01/12/2026;A;B;1,000\n".repeat(4999) + "xx;A;B;1,000\nyy;A;B;1,000\n";
    expect(refusal(await importFile(many))).toEqual([
      400,
      [{ name: "file", reason: "tooManyLines" }],
    ]);
    expect(refusal(await importFile(content, "   "))[0]).toBe(400);
    expect((await q("select count(*) as n from gestion.bank_statements")).rows[0].n).toBe(before);
  });

  it("FIN-11 a large Arabic file passes; the larger body is for this route only", async () => {
    const line = `01/12/2026;${"تحويل بنكي لفائدة الشركة ".repeat(11)};مرجع;1,000\n`;
    const content = "t\n" + line.repeat(Math.floor(699_000 / line.length));
    expect(content.length).toBeLessThanOrEqual(700_000);
    const body = importBody(content, "حساب تجريبي");
    expect(Buffer.byteLength(JSON.stringify(body))).toBeGreaterThan(1_048_576);
    const res = await post("/v1/bank-statements", body);
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().line_count).toBe(content.split("\n").length - 2);
    // every other route keeps 1 MiB
    const other = await post("/v1/payments", { reference: "x".repeat(1_100_000) });
    expect(refusal(other)).toEqual([400, [{ name: "body", reason: "invalidBody" }]]);
  });

  it("R202 the same key answers the same body and imports once", async () => {
    const body = importBody(csv([["2026-12-01", "K", "", newAmount()]], "cle"), newAccount());
    const key = randomUUID();
    const one = await call("POST", "/v1/bank-statements", accountant.cookie, body, key);
    const two = await call("POST", "/v1/bank-statements", accountant.cookie, body, key);
    expect([two.statusCode, two.json()]).toEqual([201, one.json()]);
  });
});

describe("FIN-11: the matches", () => {
  it("FIN-11 R-I a line is matched by itself when one payment of the amount has its reference in the line, 45 days before to 7 after", async () => {
    const [plain, early, late, tooEarly, tooLate, short, noDigit] = Array.from(
      { length: 7 },
      newAmount,
    ) as [number, number, number, number, number, number, number];
    const p = await paid(plain, { reference: "vir 2026-0042", paid_on: "2026-12-01" });
    // 45 days before and 7 days after the bank day (2026-11-30 and 2026-10-31)
    const e = await paid(early, { reference: "EARLY-1", paid_on: "2026-10-16" });
    const l = await paid(late, { reference: "LATE-1", paid_on: "2026-12-07" });
    await paid(tooEarly, { reference: "EARLY-2", paid_on: "2026-10-15" });
    await paid(tooLate, { reference: "LATE-2", paid_on: "2026-12-08" });
    await paid(short, { reference: "AB-1" });
    await paid(noDigit, { reference: "ABCDEFG" });
    const day = "2026-11-30";
    const made = await imported([
      [day, "VIREMENT VIR2026/0042 STE TEST", "", plain],
      [day, "VIREMENT", "early1", early],
      [day, "LATE 1 VIREMENT", "", late],
      [day, "EARLY-2", "", tooEarly],
      [day, "LATE-2", "", tooLate],
      [day, "AB-1", "", short],
      [day, "ABCDEFG", "", noDigit],
    ]);
    expect(made.matched_count, JSON.stringify(await linesOf(made.id))).toBe(3);
    const lines = await linesOf(made.id);
    for (const [amount, payment] of [
      [plain, p],
      [early, e],
      [late, l],
    ] as const) {
      const line = lines.find((x) => x.amount_millimes === amount)!;
      expect(line).toMatchObject({
        state: "matched",
        automatic: true,
        matched_at: NOW.toISOString(),
        suggested_payment: null,
      });
      expect(line.payments.map((x: Json) => x.id)).toEqual([payment]);
      expect((await auditOf(line.id)).map((a) => a.action)).toEqual(["bankLineMatched"]);
    }
    expect(lines.filter((x) => x.state === "toMatch")).toHaveLength(4);
  });

  it("FIN-11 R-I a reference is found as whole runs of letters and digits, never inside a longer number or a date", async () => {
    const cases = [
      // reference of the payment, label, reference of the line, matched
      ["10001", "VIREMENT 9100017", "", false],
      ["61208", "VIREMENT DU 2026/12/08", "", false],
      ["88102-31", "VIREMENT 88102", "31", false],
      ["VIR-88102", "VIREMENT VIR88102", "", true],
      ["VIR-88103", "VIR 88103 31/12", "", true],
      ["VIR88104", "VIREMENT", "vir.88104/A", true],
    ] as const;
    const rows: Row[] = [];
    for (const [reference, label, lineReference] of cases) {
      const amount = newAmount();
      await paid(amount, { reference });
      rows.push(["2026-12-09", label, lineReference, amount]);
    }
    const made = await imported(rows);
    const lines = await linesOf(made.id);
    expect(rows.map((r) => lines.find((l) => l.amount_millimes === r[3])!.state)).toEqual(
      cases.map((c) => (c[3] ? "matched" : "toMatch")),
    );
  });

  it("FIN-11 R-I R-J no automatic match when two payments fit or two lines claim one payment", async () => {
    const [two, claimed] = [newAmount(), newAmount()];
    await paid(two, { reference: "DOUBLE-77" });
    await paid(two, { reference: "DOUBLE-77" });
    const one = await paid(claimed, { reference: "UNIQUE-88" });
    const made = await imported([
      ["2026-12-09", "DOUBLE-77", "", two],
      ["2026-12-09", "UNIQUE-88 A", "", claimed],
      ["2026-12-09", "UNIQUE-88 B", "", claimed],
    ]);
    expect(made.matched_count).toBe(0);
    const lines = await linesOf(made.id);
    expect(lines.map((l) => l.state)).toEqual(["toMatch", "toMatch", "toMatch"]);
    // R-J: one payment of the amount is suggested, two are not
    expect(lines.find((l) => l.amount_millimes === two)!.suggested_payment).toBeNull();
    for (const l of lines.filter((x) => x.amount_millimes === claimed))
      expect(l.suggested_payment).toMatchObject({
        id: one,
        amount_millimes: claimed,
        method: "transfer",
        reference: "UNIQUE-88",
        paid_on: "2026-12-09",
        invoice_number: expect.stringMatching(/^FAC-/),
      });
  });

  it("FIN-11 R-H a person matches one line to several payments whose sum is its amount", async () => {
    const [a, b] = [newAmount(), newAmount()];
    const pa = await paid(a);
    const pb = await paid(b, { method: "check" });
    const cash = await paid(a, { method: "cash" });
    const canceled = await paid(a);
    await cancel(canceled);
    const made = await imported([
      ["2026-12-09", "VIREMENT GROUPE", "", a + b],
      ["2026-12-09", "AUTRE", "", a],
    ]);
    const line = await lineBy(made.id, a + b);
    const other = await lineBy(made.id, a);
    expect(refusal(await match(line.id, [pa]))).toEqual([
      422,
      [{ name: "payment_ids", reason: "sumDiffers" }],
    ]);
    for (const wrong of [cash, canceled, randomUUID()])
      expect(refusal(await match(other.id, [wrong]))).toEqual([
        422,
        [{ name: "payment_ids", reason: "notMatchable" }],
      ]);
    expect((await match(line.id, [pa, pa])).statusCode).toBe(400);
    expect(
      (
        await match(
          line.id,
          Array.from({ length: 51 }, () => randomUUID()),
        )
      ).statusCode,
    ).toBe(400);
    const done = await match(line.id, [pa, pb]);
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json()).toMatchObject({ state: "matched", automatic: false });
    expect(
      done
        .json()
        .payments.map((p: Json) => p.id)
        .sort(),
    ).toEqual([pa, pb].sort());
    // one payment belongs to one line at most
    expect(refusal(await match(other.id, [pa]))).toEqual([
      422,
      [{ name: "payment_ids", reason: "notMatchable" }],
    ]);
    expect(refusal(await match(line.id, [pa, pb]))).toEqual([
      409,
      [{ name: "line", reason: "notToMatch" }],
    ]);
    expect((await match(randomUUID(), [pa])).statusCode).toBe(404);
    expect((await auditOf(line.id)).map((x) => x.action)).toEqual(["bankLineMatched"]);
  });

  it("FIN-11 R-H candidates: the window with the same amount first, then nearest day; q has no window", async () => {
    const [amount, else_] = [newAmount(), newAmount()];
    const near = await paid(else_, { paid_on: "2026-08-09", reference: "CAND-NEAR" });
    const same = await paid(amount, { paid_on: "2026-08-01", reference: "CAND-SAME" });
    const far = await paid(amount, { paid_on: "2026-03-01", reference: "CAND-FAR-99" });
    const made = await imported([["2026-08-10", "CANDIDATS", "", amount]]);
    const line = await lineBy(made.id, amount);
    const list = await get(`/v1/bank-lines/${line.id}/candidates`);
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json().items.map((p: Json) => p.id)).toEqual([same, near]);
    expect(list.json().truncated).toBe(false);
    const found = await get(`/v1/bank-lines/${line.id}/candidates?q=cand-far`);
    expect(found.json().items.map((p: Json) => p.id)).toEqual([far]);
    const invoice = found.json().items[0].invoice_number as string;
    expect(
      (await get(`/v1/bank-lines/${line.id}/candidates?q=${invoice}`)).json().items,
    ).toHaveLength(1);
    expect((await get(`/v1/bank-lines/${randomUUID()}/candidates`)).statusCode).toBe(404);
  });

  it("FIN-11 R-G R-K money out is never matched; set aside needs a reason; reopen undoes a match or a set-aside", async () => {
    const amount = newAmount();
    const payment = await paid(amount);
    const out = newAmount();
    const made = await imported([
      ["2026-12-09", "INTERETS", "", amount],
      ["2026-12-09", "PRELEVEMENT", "", -out],
    ]);
    const line = await lineBy(made.id, amount);
    const debit = await lineBy(made.id, -out);
    expect(debit).toMatchObject({ state: "outgoing", suggested_payment: null });
    for (const res of [
      await match(debit.id, [payment]),
      await post(`/v1/bank-lines/${debit.id}/set-aside`, { reason: "x" }),
    ])
      expect(refusal(res)).toEqual([409, [{ name: "line", reason: "notToMatch" }]]);
    expect(refusal(await post(`/v1/bank-lines/${debit.id}/reopen`))).toEqual([
      409,
      [{ name: "line", reason: "notDecided" }],
    ]);
    for (const reason of ["", "   ", "x".repeat(201)])
      expect((await post(`/v1/bank-lines/${line.id}/set-aside`, { reason })).statusCode).toBe(400);
    const aside = await post(`/v1/bank-lines/${line.id}/set-aside`, {
      reason: "  Intérêts bancaires ",
    });
    expect(aside.json()).toMatchObject({
      state: "setAside",
      set_aside_reason: "Intérêts bancaires",
      suggested_payment: null,
    });
    expect((await match(line.id, [payment])).statusCode).toBe(409);
    const counts = (await get(`/v1/bank-lines?statement_id=${made.id}&state=setAside`)).json();
    expect(counts.items.map((l: Json) => l.id)).toEqual([line.id]);
    expect(counts.counts).toEqual({ to_match: 0, matched: 0, set_aside: 1, outgoing: 1 });
    const open = await post(`/v1/bank-lines/${line.id}/reopen`);
    expect(open.json()).toMatchObject({ state: "toMatch", set_aside_reason: null });
    expect(open.json().suggested_payment.id).toBe(payment);
    expect((await post(`/v1/bank-lines/${line.id}/reopen`)).statusCode).toBe(409);
    await match(line.id, [payment]);
    const reopened = await post(`/v1/bank-lines/${line.id}/reopen`);
    expect(reopened.json()).toMatchObject({ state: "toMatch", payments: [], matched_at: null });
    expect((await auditOf(line.id)).map((a) => a.action).sort()).toEqual([
      "bankLineMatched",
      "bankLineReopened",
      "bankLineReopened",
      "bankLineSetAside",
    ]);
  });

  it("FIN-11 R-L canceling a matched payment frees its whole line and is never blocked", async () => {
    const [a, b] = [newAmount(), newAmount()];
    const pa = await paid(a);
    const pb = await paid(b);
    const made = await imported([["2026-12-09", "DEUX FACTURES", "", a + b]]);
    const line = await lineBy(made.id, a + b);
    await match(line.id, [pa, pb]);
    await cancel(pa);
    const freed = await lineBy(made.id, a + b);
    expect(freed).toMatchObject({ state: "toMatch", payments: [], automatic: false });
    expect((await auditOf(line.id)).map((x) => x.action)).toContain("bankLineReopened");
    // the other payment is free again
    const again = await imported([["2026-12-09", "SEUL", "", b]]);
    expect((await match((await lineBy(again.id, b)).id, [pb])).statusCode).toBe(200);
  });

  it("FIN-11 R-L a match and a cancel at the same moment never leave a canceled payment matched, in both orders", async () => {
    for (const first of ["match", "cancel"] as const) {
      const amount = newAmount();
      const payment = await paid(amount);
      const made = await imported([["2026-12-09", `ORDRE ${first}`, "", amount]]);
      const line = await lineBy(made.id, amount);
      const open = async () => {
        const c = new pg.Client({ connectionString: testDb.url("fastgo_app") });
        await c.connect();
        await c.query("begin");
        await c.query(
          "select set_config('app.user_id', $1, true), set_config('app.role', 'accountant', true)",
          [accountant.id],
        );
        return c;
      };
      const matchSql = [
        "select gestion.match_bank_line($1, $2::uuid[], now())",
        [line.id, [payment]],
      ] as const;
      const cancelSql = ["select gestion.cancel_payment($1, 'test', now())", [payment]] as const;
      const [x, y] = [await open(), await open()];
      try {
        const [one, two] = first === "match" ? [matchSql, cancelSql] : [cancelSql, matchSql];
        await x.query(one[0], [...one[1]]);
        const second = y.query(two[0], [...two[1]]).then(
          () => y.query("commit").then(() => "ok"),
          (e: { code?: string }) => e.code,
        );
        await new Promise((r) => setTimeout(r, 300));
        await x.query("commit");
        expect(await second).toBe(first === "match" ? "ok" : "22023");
      } finally {
        await x.end();
        await y.end();
      }
      expect(await lineBy(made.id, amount)).toMatchObject({ state: "toMatch", payments: [] });
    }
  });
});

describe("FIN-11: removal", () => {
  it("FIN-11 R-F only the last import of an account, while no person decided a line; automatic matches go with it", async () => {
    const [a, b] = [newAmount(), newAmount()];
    const pa = await paid(a, { reference: "REMOVE-123" });
    const acc = newAccount();
    const one = await imported([["2026-12-08", "PREMIER", "", b]], acc);
    const rows: Row[] = [["2026-12-09", "REMOVE-123", "", a]];
    const content = csv(rows, "removal");
    const res = await importFile(content, acc);
    const two = res.json();
    expect(two.matched_count).toBe(1);
    expect(refusal(await del(one.id))).toEqual([409, [{ name: "statement", reason: "notLast" }]]);
    const listed = async () =>
      ((await get("/v1/bank-statements?limit=100")).json().items as Json[]).filter((s) =>
        [one.id, two.id].includes(s.id),
      );
    expect((await listed()).map((s) => [s.id, s.removable])).toEqual([
      [two.id, true],
      [one.id, false],
    ]);
    expect((await del(two.id)).statusCode).toBe(204);
    expect((await del(two.id)).statusCode).toBe(204);
    expect((await auditOf(two.id)).map((x) => x.action)).toEqual([
      "bankStatementImported",
      "bankStatementRemoved",
    ]);
    expect(await linesOf(two.id)).toEqual([]);
    expect(
      (await q("select count(*) as n from gestion.bank_line_payments where payment_id = $1", [pa]))
        .rows[0].n,
    ).toBe("0");
    expect((await del(randomUUID())).statusCode).toBe(404);
    // removed: the file can be imported again
    const again = await importFile(content, acc);
    expect([again.statusCode, again.json().matched_count]).toEqual([201, 1]);
    expect((await del(again.json().id)).statusCode).toBe(204);
    // one is the last again; a person's decision holds it
    const line = await lineBy(one.id, b);
    await post(`/v1/bank-lines/${line.id}/set-aside`, { reason: "dépôt d'espèces" });
    expect(refusal(await del(one.id))).toEqual([
      409,
      [{ name: "statement", reason: "linesDecided" }],
    ]);
    expect((await listed()).map((s) => s.removable)).toEqual([false]);
    await post(`/v1/bank-lines/${line.id}/reopen`);
    expect((await del(one.id)).statusCode).toBe(204);
  });

  it("FIN-11 the statements and the lines are paged by cursor", async () => {
    await imported([
      ["2026-12-01", "PAGE 1", "", newAmount()],
      ["2026-12-02", "PAGE 2", "", newAmount()],
    ]);
    await imported([["2026-12-01", "PAGE 3", "", newAmount()]]);
    for (const url of ["/v1/bank-statements?limit=1", "/v1/bank-lines?limit=1"]) {
      const first = (await get(url)).json();
      const second = (await get(`${url}&cursor=${first.next_cursor}`)).json();
      expect(second.items).toHaveLength(1);
      expect(second.items[0].id).not.toBe(first.items[0].id);
      expect((await get(`${url}&cursor=abc`)).statusCode).toBe(400);
    }
    const days = (await get("/v1/bank-lines?from=2026-12-02&to=2026-12-02&limit=100")).json()
      .items as Json[];
    expect(days.every((l) => l.day === "2026-12-02") && days.length > 0).toBe(true);
    expect((await get("/v1/bank-lines?from=2026-13-02")).statusCode).toBe(400);
  });
});

describe("FIN-11: rights, audit and the books", () => {
  it("FIN-11 R-B DR26 only the accountant, at the API and in the definers", async () => {
    const made = await imported([["2026-12-01", "DROITS", "", newAmount()]]);
    const [line] = await linesOf(made.id);
    const routes = [
      ["GET", "/v1/bank-statements"],
      ["POST", "/v1/bank-statements", importBody("t\n01/12/2026;a;b;1,000", "x")],
      ["DELETE", `/v1/bank-statements/${made.id}`],
      ["GET", "/v1/bank-lines"],
      ["GET", `/v1/bank-lines/${line!.id}/candidates`],
      ["POST", `/v1/bank-lines/${line!.id}/match`, { payment_ids: [randomUUID()] }],
      ["POST", `/v1/bank-lines/${line!.id}/set-aside`, { reason: "x" }],
      ["POST", `/v1/bank-lines/${line!.id}/reopen`],
    ] as const;
    const at = "2026-12-10T09:00:00Z";
    const definers: [string, unknown[]][] = [
      [
        "select gestion.import_bank_statement('a', 'a', 'f', repeat('0', 64), '{}', '[]', '[]', '{}', $1)",
        [at],
      ],
      ["select gestion.remove_bank_statement($1, $2)", [made.id, at]],
      ["select gestion.match_bank_line($1, $2::uuid[], $3)", [line!.id, [randomUUID()], at]],
      ["select gestion.set_aside_bank_line($1, 'x', $2)", [line!.id, at]],
      ["select gestion.reopen_bank_line($1, $2)", [line!.id, at]],
      ["select gestion.list_bank_statements(null, null, 10)", []],
      ["select gestion.list_bank_lines(null, null, null, null, null, null, null, 10)", []],
      ["select gestion.bank_line_candidates($1, null, 10)", [line!.id]],
    ];
    for (const role of OTHERS) {
      const who = await person(role);
      for (const [method, url, body] of routes) {
        const res = await call(method, url, who.cookie, body);
        expect([role, method, url, res.statusCode]).toEqual([role, method, url, 403]);
      }
      for (const [text, values] of definers)
        expect([
          role,
          text,
          await codeOf(asApp(testDb, { user: who.id, role }, text, values)),
        ]).toEqual([role, text, "42501"]);
      // a session that claims the role does not have it: the stored one is read (RV-19)
      expect(
        await codeOf(
          asApp(testDb, { user: who.id, role: "accountant" }, definers[1]![0], definers[1]![1]),
        ),
      ).toBe("42501");
      // RLS: nothing to read, and no write for anyone
      const read = await asApp(testDb, { user: who.id, role }, "select id from gestion.bank_lines");
      expect([role, read.length]).toEqual([role, 0]);
    }
    for (const [method, url, body] of routes)
      expect((await call(method, url, "", body)).statusCode).toBe(401);
    for (const table of ["bank_statements", "bank_lines", "bank_line_payments"])
      expect(
        await codeOf(
          asApp(
            testDb,
            { user: accountant.id, role: "accountant" },
            `delete from gestion.${table}`,
          ),
        ),
      ).toBe("42501");
    await expect(q("update gestion.bank_lines set label = 'x'")).rejects.toThrow(/never changes/);
  });

  it("FIN-11 R-M the audit holds ids, counts, account and file name, never a label, a reference or a customer", async () => {
    const amount = newAmount();
    await paid(amount, { reference: "SECRET-REF-9" });
    const made = await imported([["2026-12-09", "SECRET-LABEL SECRET-REF-9", "", amount]]);
    const line = await lineBy(made.id, amount);
    await post(`/v1/bank-lines/${line.id}/reopen`);
    await post(`/v1/bank-lines/${line.id}/set-aside`, { reason: "SECRET-REASON" });
    const events = [...(await auditOf(made.id)), ...(await auditOf(line.id))];
    expect(events.map((e) => e.action).sort()).toEqual([
      "bankLineMatched",
      "bankLineReopened",
      "bankLineSetAside",
      "bankStatementImported",
    ]);
    expect(JSON.stringify(events)).not.toMatch(/SECRET/);
    expect(events.find((e) => e.action === "bankStatementImported")!.details).toEqual({
      account: made.account,
      file_name: "releve.csv",
      line_count: 1,
      known_count: 0,
      look_alike_count: 0,
      matched_count: 1,
      skipped_count: 0,
    });
  });

  it("FIN-11 R-A matching a payment of a closed month leaves payments, invoices, entries and balances byte-identical", async () => {
    const [a, b] = [newAmount(), newAmount()];
    const pa = await paid(a, { paid_on: "2026-11-20", reference: "CLOSED-2026-1" });
    const pb = await paid(b, { paid_on: "2026-11-21" });
    const closing = (
      await q(
        `insert into gestion.accounting_closings (month, closed_by, closed_at, open_cash_sessions, undecided_counts, ttn_pending)
         values ('2026-11-01', $1, now(), 0, 0, 0) returning id`,
        [accountant.id],
      )
    ).rows[0].id as string;
    await q(
      "insert into gestion.accounting_closing_balances (closing_id, account, balance) values ($1, 'bank', 5)",
      [closing],
    );
    const books = async () => {
      const out: string[] = [];
      for (const text of [
        "select * from gestion.payments order by id",
        "select * from gestion.invoices order by id",
        "select * from gestion.accounting_lines('2026-01-01', '2027-12-31') order by entry_id, line",
        "select * from gestion.accounting_closings order by id",
        "select * from gestion.accounting_closing_balances order by closing_id, account",
      ])
        out.push(JSON.stringify((await q(text)).rows));
      return out;
    };
    const before = await books();
    const made = await imported([
      ["2026-11-20", "CLOSED-2026-1", "", a],
      ["2026-11-21", "SANS REFERENCE", "", b],
    ]);
    expect(made.matched_count).toBe(1);
    const line = await lineBy(made.id, b);
    expect((await match(line.id, [pb])).statusCode).toBe(200);
    await post(`/v1/bank-lines/${line.id}/reopen`);
    expect(await books()).toEqual(before);
    expect((await lineBy(made.id, a)).payments[0].id).toBe(pa);
  });
});

// A guard against a hang, never a measure of speed: a comparison pair by pair took 58 to 70 s on a quiet machine (1.7 to 4.2 s now), and
// more on GitHub (5.6 s now).
const HANG_MS = 50_000;
const LIST_HANG_MS = 10_000;

describe("FIN-11: size", () => {
  it("FIN-11 5 000 lines import in seconds, not minutes, with 50 000 payments and 50 000 lines kept; lists stay quick", async () => {
    const invoice = await invoiceDue(1000);
    await q(
      `insert into gestion.payments (invoice_id, amount_millimes, method, reference, paid_on, source, entered_by, entered_at)
       select $1, 5000000 + g, 'transfer', 'PERF-' || g, date '2026-12-01' + (g % 9), 'manual', $2, now()
         from generate_series(1, 50000) g`,
      [invoice, accountant.id],
    );
    const statement = (
      await q(
        `insert into gestion.bank_statements (account, account_key, file_name, sha256, columns, imported_by, imported_at, first_day, last_day,
                                              line_count, known_count, look_alike_count, skipped)
         values ('Perf', 'perf', 'f', repeat('a', 64), '{}', $1, now(), '2026-01-01', '2026-12-01', 50000, 0, 0, '[]') returning id`,
        [accountant.id],
      )
    ).rows[0].id as string;
    await q(
      `insert into gestion.bank_lines (statement_id, account_key, day, amount_millimes, label, line_key, occurrence)
       select $1, 'perf', date '2026-01-01' + (g % 300), 9000000 + g, 'ANCIEN ' || g, 'ANCIEN' || g || '|', 1
         from generate_series(1, 50000) g`,
      [statement],
    );
    await q("analyze gestion.payments");
    await q("analyze gestion.bank_lines");
    const rows = Array.from({ length: 5000 }, (_, i): Row => [
      "2026-12-09",
      `VIREMENT PERF-${i + 1} CLIENT`,
      "",
      5000001 + i,
    ]);
    const content = csv(rows, "performance");
    // The best of three: a pause of the machine is not a slow query.
    const quickest = async (url: string) => {
      let ms = Infinity;
      for (let run = 0; run < 3; run++) {
        const from = performance.now();
        expect((await get(url)).statusCode).toBe(200);
        ms = Math.min(ms, performance.now() - from);
      }
      return Math.round(ms);
    };
    let start = performance.now();
    const res = await importFile(content, "Perf");
    const importMs = performance.now() - start;
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toMatchObject({ line_count: 5000, matched_count: 5000 });
    const times: Record<string, number> = { import: Math.round(importMs) };
    for (const [name, url] of [
      ["lines", "/v1/bank-lines?limit=100"],
      ["toMatch", "/v1/bank-lines?state=toMatch&limit=100"],
      ["account", "/v1/bank-lines?account=perf&state=matched&limit=100"],
      ["statements", "/v1/bank-statements"],
    ] as const)
      times[name] = await quickest(url);
    // Delivery prices repeat: 5 000 lines and 10 000 payments of ONE amount must not be compared pair by pair.
    await q(
      `insert into gestion.payments (invoice_id, amount_millimes, method, reference, paid_on, source, entered_by, entered_at)
       select $1, 7000000, 'transfer', 'SAME-' || lpad(g::text, 6, '0'), date '2026-12-01' + (g % 9), 'manual', $2, now()
         from generate_series(1, 10000) g`,
      [invoice, accountant.id],
    );
    await q("analyze gestion.payments");
    const same = csv(
      Array.from({ length: 5000 }, (_, i): Row => [
        "2026-12-09",
        `VIREMENT RECU AGENCE CENTRE SAME-${String(i + 1).padStart(6, "0")} CLIENT`,
        "",
        7000000,
      ]),
      "one price",
    );
    start = performance.now();
    const onePrice = await importFile(same, "Perf 2");
    times.onePrice = Math.round(performance.now() - start);
    expect(onePrice.json()).toMatchObject({ line_count: 5000, matched_count: 5000 });
    // the worst suggestion: every payment of the price is matched, and 100 lines of that price ask for one
    await q(
      `insert into gestion.bank_lines (statement_id, account_key, day, amount_millimes, label, line_key, occurrence)
       select $1, 'perf', date '2026-12-31', 7000000, 'MEME PRIX ' || g, 'MEMEPRIX' || g || '|', 1 from generate_series(1, 100) g`,
      [statement],
    );
    await q(
      `insert into gestion.bank_line_payments (payment_id, line_id)
       select p.id, (select l.id from gestion.bank_lines l where l.statement_id = $1 limit 1)
         from gestion.payments p where p.amount_millimes = 7000000 on conflict do nothing`,
      [statement],
    );
    await q("analyze gestion.bank_line_payments");
    times.samePriceList = await quickest("/v1/bank-lines?from=2026-12-31&limit=100");
    const worst = await get("/v1/bank-lines?from=2026-12-31&limit=100");
    expect(worst.json().items).toHaveLength(100);
    console.log(`FIN-11 times (ms): ${JSON.stringify(times)}`);
    expect(importMs).toBeLessThan(HANG_MS);
    for (const [name, ms] of Object.entries(times))
      if (name !== "import" && name !== "onePrice")
        expect([name, ms < LIST_HANG_MS]).toEqual([name, true]);
    expect(times.onePrice).toBeLessThan(HANG_MS);
  }, 120_000);

  it("FIN-11 2 000 long lines of many runs against 2 000 free payments of one amount and 90 reference lengths: in seconds, not minutes", async () => {
    const invoice = await invoiceDue(1000);
    // references of 90 lengths, 5 to 94 runs, whose first and last runs are in every line; none is found whole (run 4 is "2")
    await q(
      `insert into gestion.payments (invoice_id, amount_millimes, method, reference, paid_on, source, entered_by, entered_at)
       select $1, 8000000, 'transfer', overlay(left(repeat('A1', 50), 5 + g % 90) placing '2' from 4 for 1), date '2026-12-05', 'manual',
              $2, now()
         from generate_series(1, 2000) g`,
      [invoice, accountant.id],
    );
    await q("analyze gestion.payments");
    const rows = Array.from({ length: 2000 }, (_, i): Row => [
      "2026-12-05",
      `${"A1".repeat(140)} ${String(i).padStart(4, "0")}`,
      "",
      8000000,
    ]);
    const content = csv(rows, "long lines");
    const start = performance.now();
    const res = await importFile(content, "Perf 3");
    const ms = performance.now() - start;
    console.log(`FIN-11 long lines (ms): ${Math.round(ms)}`);
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toMatchObject({ line_count: 2000, matched_count: 0 });
    expect(ms).toBeLessThan(HANG_MS);
  }, 180_000);
});

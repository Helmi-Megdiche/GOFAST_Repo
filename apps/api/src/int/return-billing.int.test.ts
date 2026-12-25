/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { Ajv2020 } from "ajv/dist/2020.js";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { dispatchOptions } from "../dispatch/wiring.ts";
import { bundledSpecPath } from "../http/spec.ts";
import { invoicesOptions } from "../invoices/wiring.ts";
import { paymentsOptions } from "../payments/wiring.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { refundsOptions } from "../refunds/wiring.ts";
import { account, asApp, codeOf, individual, seedMission, seedOrder } from "./cash-seed.ts";
import { FlakyStore } from "./flaky-store.ts";
import { expectDbError, startRedis, startTestDb, type TestDb } from "./harness.ts";

// INV4 (R501, R504, R605, R606, R607, R608; T25, T44; DR10, DR26): the hand-back of a returned parcel, the return fee it charges, the invoice at the
// order's end, the credit note and the traced refund, over HTTP against a real database. The orders are seeded by the superuser (fake names and phones);
// everything under test goes through the routes.

const ORIGIN = "https://gofast.example";
/** The API clock of the run (RV-08). */
const clock = { now: Date.parse("2026-12-10T09:00:00Z") };

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
/** The idempotency store and its own lead on the API clock (the 5 minute lock). */
let store: FlakyStore;
const storeClock = { ahead: 0 };
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const rows = async (text: string, values: unknown[] = []) =>
  (await q(text, values)).rows as Record<string, any>[];

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  const now = () => new Date(clock.now);
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) };
  store = new FlakyStore(appDb, () => clock.now + storeClock.ahead);
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(
    auth,
    invoicesOptions({ db: appDb }),
    paymentsOptions({ db: appDb, now }),
    refundsOptions({ db: appDb, now }),
    dispatchOptions({ authSecret: "s".repeat(40), db: appDb, now }),
  );
  app = await createApp(
    { trustProxy: false },
    {
      ...auth,
      controllers: merged.controllers,
      providers: merged.providers,
      idempotency: store,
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
const matchesContract = (
  path: string,
  status: number,
  body: unknown,
  method: "get" | "post" = "post",
): boolean => {
  const validate = ajv.compile({
    ...deref(spec.paths[path][method].responses[String(status)]).content["application/json"].schema,
    components: spec.components,
  });
  const ok = validate(body);
  if (!ok) console.error(JSON.stringify(validate.errors, null, 1));
  return ok as boolean;
};
const post = (url: string, body: unknown, cookie: string, key: string | null = randomUUID()) =>
  app.inject({
    method: "POST",
    url,
    remoteAddress: "10.34.0.9",
    payload: body as object,
    headers: {
      cookie: `session=${cookie}`,
      origin: ORIGIN,
      ...(key ? { "idempotency-key": key } : {}),
    },
  }) as unknown as Promise<{ statusCode: number; json: () => Json }>;

type Who = { id: string; cookie: string };
async function person(role: string): Promise<Who> {
  const id = await account(testDb, role);
  const validFrom = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
  return { id, cookie: await new SessionStore(redis).create(id, true, validFrom) };
}
let ops: Who;
let agent: Who;
let serviceDesk: Who;
let accountant: Who;
let admin: Who;
let priv: Awaited<ReturnType<typeof individual>>;
let merchant: { userA: string; companyA: string; addressA: string };
beforeAll(async () => {
  ops = await person("operations");
  agent = await person("agent");
  serviceDesk = await person("customer_service");
  accountant = await person("accountant");
  admin = await person("admin");
  priv = await individual(testDb);
  const userA = await account(testDb, "merchant");
  const companyA = (
    await q(
      `insert into core.companies (legal_name, tax_number) values ('Societe Fictive', 'TN-FAKE-44') returning id`,
    )
  ).rows[0].id as string;
  await q(
    "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
    [companyA, userA],
  );
  const addressA = (
    await q(
      `insert into core.addresses (owner_company_id, line) values ($1, 'Rue Societe') returning id`,
      [companyA],
    )
  ).rows[0].id as string;
  merchant = { userA, companyA, addressA };
});

/** An order on its way: `in_transit`, its parcels in the given states (the fixture of the dispatch tests). */
async function onItsWay(
  o: {
    segment?: "b2b" | "b2c";
    total?: number;
    paymentMode?: "cashPickup" | "cashDelivery" | "account";
    parcels?: string[];
  } = {},
): Promise<{ id: string; parcels: string[] }> {
  const states = o.parcels ?? ["returning"];
  const order = await seedOrder(testDb, merchant, priv, {
    segment: o.segment ?? "b2c",
    total: o.total ?? 20000,
    paymentMode: o.paymentMode,
    parcels: states.map(() => ({})),
  });
  await q("update core.orders set status = 'in_transit' where id = $1", [order.id]);
  for (const [i, status] of states.entries())
    await q("update core.parcels set status = $2 where id = $1", [order.parcels[i], status]);
  return order;
}
const handBack = (parcel: string, body: Json, who: Who = ops, key: string | null = null) =>
  post(
    `/v1/parcels/${parcel}/hand-back`,
    { from: "returning", fault: "none", ...body },
    who.cookie,
    key,
  );
const orderStatus = async (id: string) =>
  (await rows("select status from core.orders where id = $1", [id]))[0]!.status as string;
const invoiceOf = async (order: string) =>
  (
    await rows(
      "select id, customer_id, company_id, total_millimes, due_millimes, status from gestion.invoices where source_order_id = $1",
      [order],
    )
  )[0];
const lines = async (invoice: string) =>
  rows(
    "select kind, net_millimes, parcel_id from gestion.invoice_lines where invoice_id = $1 order by kind, net_millimes",
    [invoice],
  );
const events = async (order: string) =>
  rows(
    "select subject_type, from_status, to_status, reason_note, actor_id, occurred_at from core.status_events where order_id = $1 and to_status in ('returned', 'partially_delivered') order by subject_type",
    [order],
  );

describe("DR10 R501: the hand-back route", () => {
  it("DR10 R501 R606 hand-back with fault none: the parcel is returned, the order ends `returned` and its history is written with the actor and the API clock", async () => {
    const o = await onItsWay();
    const res = await handBack(o.parcels[0]!, { reason: "  remis au bureau " });
    expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
    expect(matchesContract("/v1/parcels/{id}/hand-back", 200, res.json())).toBe(true);
    expect(res.json()).toMatchObject({ id: o.parcels[0], order_id: o.id, status: "returned" });
    expect(await orderStatus(o.id)).toBe("returned");
    expect(
      (await rows("select return_fault from core.parcels where id = $1", [o.parcels[0]]))[0]!
        .return_fault,
    ).toBe("none");
    const ev = await events(o.id);
    expect(ev.map((e) => [e.subject_type, e.from_status, e.to_status, e.actor_id])).toEqual([
      ["order", "in_transit", "returned", ops.id],
      ["parcel", "returning", "returned", ops.id],
    ]);
    expect(ev.find((e) => e.subject_type === "parcel")!.reason_note).toBe("remis au bureau");
    expect(new Date(ev[0]!.occurred_at).toISOString()).toBe("2026-12-10T09:00:00.000Z");
  });

  it("DR10 the agent and the logistics roles may hand back, a customer and the accountant may not (403, nothing written)", async () => {
    const o = await onItsWay({ parcels: ["returning", "returning"] });
    expect((await handBack(o.parcels[0]!, {}, agent)).statusCode).toBe(200);
    for (const who of [serviceDesk, accountant]) {
      const res = await handBack(o.parcels[1]!, {}, who);
      expect(res.statusCode).toBe(403);
    }
    expect(await orderStatus(o.id)).toBe("in_transit");
  });

  it("DR10 R501 replay by state: an already returned parcel answers 200 again, nothing new is written or charged", async () => {
    const o = await onItsWay();
    expect((await handBack(o.parcels[0]!, {})).statusCode).toBe(200);
    const before = [
      (await events(o.id)).length,
      (await rows("select 1 from core.return_charges where order_id = $1", [o.id])).length,
    ];
    const again = await handBack(o.parcels[0]!, { fault: "gofast", reason: "autre" });
    expect([again.statusCode, again.json().status]).toEqual([200, "returned"]);
    expect([
      (await events(o.id)).length,
      (await rows("select 1 from core.return_charges where order_id = $1", [o.id])).length,
    ]).toEqual(before);
    expect(
      (await rows("select return_fault from core.parcels where id = $1", [o.parcels[0]]))[0]!
        .return_fault,
    ).toBe("none");
  });

  it("DR10 R501 staleFrom and notReturning are 409, nothing written; an unknown parcel is 404", async () => {
    const o = await onItsWay({ parcels: ["at_depot", "returning"] });
    const stale = await handBack(o.parcels[1]!, { from: "at_depot" });
    expect([stale.statusCode, stale.json().error.fields]).toEqual([
      409,
      [{ name: "from", reason: "staleFrom" }],
    ]);
    const notReturning = await handBack(o.parcels[0]!, { from: "at_depot" });
    expect([notReturning.statusCode, notReturning.json().error.fields]).toEqual([
      409,
      [{ name: "from", reason: "notReturning" }],
    ]);
    for (const status of ["in_transit", "delivery_failed", "lost", "handed_over"]) {
      const p = await onItsWay({ parcels: [status, "in_transit"] });
      const res = await handBack(p.parcels[0]!, { from: status });
      expect([status, res.statusCode, res.json().error.fields[0].reason]).toEqual([
        status,
        409,
        "notReturning",
      ]);
    }
    expect(
      (await rows("select 1 from core.return_charges where order_id = $1", [o.id])).length,
    ).toBe(0);
    expect((await handBack(randomUUID(), {})).statusCode).toBe(404);
  });

  it("R606 fault gofast without a reason (absent, empty, blank) is 400 required on `reason`, nothing written; with a reason it goes through and charges nothing", async () => {
    const o = await onItsWay();
    for (const reason of [undefined, "", "   "]) {
      const res = await handBack(o.parcels[0]!, {
        fault: "gofast",
        ...(reason === undefined ? {} : { reason }),
      });
      expect([res.statusCode, res.json().error.code]).toEqual([400, "VALIDATION_FAILED"]);
      if (reason !== "")
        expect(res.json().error.fields).toEqual([{ name: "reason", reason: "required" }]);
    }
    expect(await orderStatus(o.id)).toBe("in_transit");
    const ok = await handBack(o.parcels[0]!, {
      fault: "gofast",
      reason: "colis abîmé par un livreur",
    });
    expect(ok.statusCode).toBe(200);
    expect(
      (await rows("select 1 from core.return_charges where order_id = $1", [o.id])).length,
    ).toBe(0);
    expect((await events(o.id)).find((e) => e.subject_type === "parcel")!.reason_note).toBe(
      "colis abîmé par un livreur",
    );
  });
});

describe("T25 R606 R607 R605: the return fee on the invoice", () => {
  it("T25 R605 R606 fault none, 20000 freight and the 5000 fee: one invoice with a freight line and a returnFee line of the parcel", async () => {
    const o = await onItsWay();
    expect((await handBack(o.parcels[0]!, {})).statusCode).toBe(200);
    const inv = (await invoiceOf(o.id))!;
    expect([inv.customer_id, inv.company_id, inv.total_millimes, inv.due_millimes]).toEqual([
      priv.owner,
      null,
      "25000",
      "25000",
    ]);
    expect(await lines(inv.id)).toEqual([
      { kind: "freight", net_millimes: "20000", parcel_id: null },
      { kind: "returnFee", net_millimes: "5000", parcel_id: o.parcels[0] },
    ]);
  });

  it("T44 R607 a refused freight-due parcel (the recipient pays the freight, cash on delivery) handed back bills the freight and the return fee to the SENDER", async () => {
    const o = await onItsWay({ paymentMode: "cashDelivery" });
    await q("update core.orders set freight_payer = 'recipient' where id = $1", [o.id]);
    expect(
      (await handBack(o.parcels[0]!, { reason: "refusé par le destinataire" })).statusCode,
    ).toBe(200);
    const inv = (await invoiceOf(o.id))!;
    expect([inv.customer_id, inv.total_millimes]).toEqual([priv.owner, "25000"]);
    expect((await lines(inv.id)).map((l) => [l.kind, l.net_millimes])).toEqual([
      ["freight", "20000"],
      ["returnFee", "5000"],
    ]);
    expect(
      (
        await rows(
          "select account_id, amount_millimes from core.return_charges where order_id = $1",
          [o.id],
        )
      )[0],
    ).toEqual({ account_id: priv.owner, amount_millimes: "5000" });
  });

  it("T25 R501 R606 two parcels, one still on the way: the charge is written now, the order ends only with the last parcel; the invoice has ONE returnFee line and the order is partially_delivered", async () => {
    const o = await onItsWay({ parcels: ["returning", "in_transit"] });
    expect((await handBack(o.parcels[0]!, {})).statusCode).toBe(200);
    expect(await orderStatus(o.id)).toBe("in_transit");
    expect(await invoiceOf(o.id)).toBeUndefined();
    expect(
      (
        await rows("select amount_millimes from core.return_charges where order_id = $1", [o.id])
      ).map((r) => r.amount_millimes),
    ).toEqual(["5000"]);
    // the other parcel is delivered by the driver's flow (simulated): the order ends partially_delivered and the invoice is made at commit
    await q("update core.parcels set status = 'handed_over' where id = $1", [o.parcels[1]]);
    await q("update core.orders set status = 'partially_delivered' where id = $1", [o.id]);
    const inv = (await invoiceOf(o.id))!;
    expect((await lines(inv.id)).map((l) => [l.kind, l.net_millimes, l.parcel_id])).toEqual([
      ["freight", "20000", null],
      ["returnFee", "5000", o.parcels[0]],
    ]);
  });

  it("R501 the hand-back of the last open parcel next to a delivered one ends the order partially_delivered, with one returnFee line", async () => {
    const o = await onItsWay({ parcels: ["returning", "handed_over"] });
    expect((await handBack(o.parcels[0]!, {})).statusCode).toBe(200);
    expect(await orderStatus(o.id)).toBe("partially_delivered");
    const inv = (await invoiceOf(o.id))!;
    expect((await lines(inv.id)).filter((l) => l.kind === "returnFee")).toHaveLength(1);
  });

  it("R605 a company's cash order returned: the charge carries the company, the invoice has the returnFee line, and no member's return balance moves", async () => {
    const o = await onItsWay({ segment: "b2b", paymentMode: "cashPickup" });
    expect((await handBack(o.parcels[0]!, {})).statusCode).toBe(200);
    expect(
      await rows(
        "select account_id, company_id, amount_millimes from core.return_charges where order_id = $1",
        [o.id],
      ),
    ).toEqual([{ account_id: null, company_id: merchant.companyA, amount_millimes: "5000" }]);
    const inv = (await invoiceOf(o.id))!;
    expect((await lines(inv.id)).map((l) => [l.kind, l.net_millimes])).toEqual([
      ["freight", "20000"],
      ["returnFee", "5000"],
    ]);
    expect(inv.company_id).toBe(merchant.companyA);
    expect(
      Number((await rows("select core.return_balance($1) as b", [merchant.userA]))[0]!.b),
    ).toBe(0);
  });

  it("R606 an order paid on account has no per-order invoice, but the charge row still exists for the monthly bill (FIN-02)", async () => {
    const o = await onItsWay({ segment: "b2b", paymentMode: "account" });
    expect((await handBack(o.parcels[0]!, {})).statusCode).toBe(200);
    expect(await invoiceOf(o.id)).toBeUndefined();
    expect(
      (await rows("select company_id from core.return_charges where order_id = $1", [o.id])).map(
        (r) => r.company_id,
      ),
    ).toEqual([merchant.companyA]);
  });
});

describe("T25 R606 R608 #358: credit note, refund, and what is still due", () => {
  const propose = (invoice: string, total: number) =>
    post(
      "/v1/credit-notes",
      { invoice_id: invoice, total_millimes: total, reason: "erreur du livreur" },
      serviceDesk.cookie,
    );
  async function issuedNote(invoice: string, total: number): Promise<string> {
    const made = await propose(invoice, total);
    expect(made.statusCode, JSON.stringify(made.json())).toBe(201);
    const id = made.json().id as string;
    expect((await post(`/v1/credit-notes/${id}/approve`, {}, ops.cookie)).statusCode).toBe(200);
    const issued = await post(`/v1/credit-notes/${id}/issue`, {}, accountant.cookie);
    expect(issued.statusCode, JSON.stringify(issued.json())).toBe(200);
    return id;
  }
  const pay = (invoice: string, amount: number, ref = "REC-INV4") =>
    post(
      "/v1/payments",
      {
        invoice_id: invoice,
        amount_millimes: amount,
        method: "cash",
        reference: ref,
        paid_on: "2026-12-09",
      },
      accountant.cookie,
    );
  const refund = (note: string, amount: number, over: Json = {}, key: string = randomUUID()) =>
    post(
      "/v1/refunds",
      {
        credit_note_id: note,
        amount_millimes: amount,
        method: "transfer",
        reference: "VIR-INV4",
        refunded_on: "2026-12-10",
        ...over,
      },
      accountant.cookie,
      key,
    );
  const due = async (invoice: string) =>
    (await rows("select due_millimes, status from gestion.invoices where id = $1", [invoice]))[0]!;

  it("T25 R606 fault gofast: no return fee; credit note proposed, approved, issued; the cash already paid is refunded within the overpaid; the due stays 0; a refund over the overpaid or the credit note is 422 exceedsRefundable", async () => {
    const o = await onItsWay();
    expect(
      (await handBack(o.parcels[0]!, { fault: "gofast", reason: "colis égaré puis retrouvé" }))
        .statusCode,
    ).toBe(200);
    const inv = (await invoiceOf(o.id))!;
    expect((await lines(inv.id)).map((l) => l.kind)).toEqual(["freight"]);
    expect(inv.total_millimes).toBe("20000");
    // 15000 of the 20000 was paid in cash; the whole freight is credited (R803: three people): the customer owes nothing and 15000 is theirs to take back
    expect((await pay(inv.id, 15000)).statusCode).toBe(201);
    // a credit note that is only proposed or approved cannot be refunded (R606): creditNoteNotFound
    const draft = (await propose(inv.id, 20000)).json().id as string;
    const proposedRefund = await refund(draft, 1);
    expect([proposedRefund.statusCode, proposedRefund.json().error.fields]).toEqual([
      422,
      [{ name: "credit_note_id", reason: "creditNoteNotFound" }],
    ]);
    await post(`/v1/credit-notes/${draft}/approve`, {}, ops.cookie);
    expect((await refund(draft, 1)).statusCode).toBe(422);
    expect((await post(`/v1/credit-notes/${draft}/issue`, {}, accountant.cookie)).statusCode).toBe(
      200,
    );
    expect(await due(inv.id)).toEqual({ due_millimes: "0", status: "paid" });
    // over the overpaid (15000 paid, 0 owed): 15001
    const over = await refund(draft, 15001);
    expect([over.statusCode, over.json().error.fields]).toEqual([
      422,
      [{ name: "amount_millimes", reason: "exceedsRefundable" }],
    ]);
    // the day after today in Africa/Tunis; a blank reference
    const future = await refund(draft, 1000, { refunded_on: "2026-12-11" });
    expect([future.statusCode, future.json().error.fields]).toEqual([
      422,
      [{ name: "refunded_on", reason: "futureDate" }],
    ]);
    const blank = await refund(draft, 1000, { reference: "   " });
    expect([blank.statusCode, blank.json().error.fields]).toEqual([
      400,
      [{ name: "reference", reason: "required" }],
    ]);
    expect(
      (await rows("select 1 from gestion.refunds where invoice_id = $1", [inv.id])).length,
    ).toBe(0);
    // the refund: 15000, transfer
    const key = randomUUID();
    const done = await refund(draft, 15000, {}, key);
    expect(done.statusCode, JSON.stringify(done.json())).toBe(201);
    expect(matchesContract("/v1/refunds", 201, done.json())).toBe(true);
    expect(done.json()).toMatchObject({
      credit_note_id: draft,
      invoice_id: inv.id,
      amount_millimes: 15000,
      method: "transfer",
      reference: "VIR-INV4",
      refunded_on: "2026-12-10",
      entered_by: { id: accountant.id },
      entered_at: "2026-12-10T09:00:00.000Z",
    });
    // the invoice is still settled: 0 due, paid (R602: the credit note and the refund, not an edit of the invoice)
    expect(await due(inv.id)).toEqual({ due_millimes: "0", status: "paid" });
    // nothing more to refund (R606: money paid back is no longer overpaid)
    expect((await refund(draft, 1)).statusCode).toBe(422);
    // R202: the same key and content answers 201 with the same body, one row; the same key with other content is 409
    const replay = await refund(draft, 15000, {}, key);
    expect([replay.statusCode, replay.json().id]).toEqual([201, done.json().id]);
    expect((await refund(draft, 14000, {}, key)).statusCode).toBe(409);
    expect(
      (await rows("select 1 from gestion.refunds where invoice_id = $1", [inv.id])).length,
    ).toBe(1);
    expect(
      (
        await rows(
          "select action from gestion.audit_events where entity = 'refund' and entity_id = $1",
          [done.json().id],
        )
      ).map((r) => r.action),
    ).toEqual(["refundEntered"]);
  });

  it("R606 a refund is also at most what is left of its own credit note: two credit notes, the first cannot be refunded more than its total", async () => {
    const o = await onItsWay();
    await handBack(o.parcels[0]!, { fault: "gofast", reason: "erreur" });
    const inv = (await invoiceOf(o.id))!;
    await pay(inv.id, 20000);
    const n1 = await issuedNote(inv.id, 8000);
    const n2 = await issuedNote(inv.id, 4000);
    // 12000 are overpaid, but 8001 is more than the first credit note
    expect((await refund(n1, 8001)).statusCode).toBe(422);
    expect((await refund(n1, 8000)).statusCode).toBe(201);
    expect((await refund(n1, 1)).statusCode).toBe(422);
    expect((await refund(n2, 4001)).statusCode).toBe(422);
    expect((await refund(n2, 4000)).statusCode).toBe(201);
    expect(await due(inv.id)).toEqual({ due_millimes: "0", status: "paid" });
  });

  it("R606 nothing refundable when the customer paid less than what the credit note leaves them owing: 3000 overpaid of an 8000 credit note", async () => {
    const o = await onItsWay();
    await handBack(o.parcels[0]!, { fault: "gofast", reason: "erreur" });
    const inv = (await invoiceOf(o.id))!;
    await pay(inv.id, 15000);
    const note = await issuedNote(inv.id, 8000);
    expect(await due(inv.id)).toEqual({ due_millimes: "0", status: "paid" });
    expect((await refund(note, 3001)).statusCode).toBe(422);
    expect((await refund(note, 3000)).statusCode).toBe(201);
    expect(await due(inv.id)).toEqual({ due_millimes: "0", status: "paid" });
    // an unpaid invoice: nothing was paid, nothing to give back
    const o2 = await onItsWay();
    await handBack(o2.parcels[0]!, { fault: "gofast", reason: "erreur" });
    const inv2 = (await invoiceOf(o2.id))!;
    const note2 = await issuedNote(inv2.id, 5000);
    expect((await refund(note2, 1)).statusCode).toBe(422);
  });

  it("#358 item 1 R605 a credit note goes to the freight first, like a payment: the return fee still counts in the balance after a credit note of the whole freight, and shrinks only when the note eats into it", async () => {
    const o = await onItsWay();
    await handBack(o.parcels[0]!, {});
    const inv = (await invoiceOf(o.id))!;
    const balance = async () =>
      Number((await rows("select core.return_balance($1) as b", [priv.owner]))[0]!.b);
    const before = await balance();
    await issuedNote(inv.id, 20000);
    // 25000 - 20000 = 5000 still due, all of it the fee: the same balance as before the note
    expect(await due(inv.id)).toEqual({ due_millimes: "5000", status: "partial" });
    expect(await balance()).toBe(before);
    await issuedNote(inv.id, 2000);
    expect(await due(inv.id)).toEqual({ due_millimes: "3000", status: "partial" });
    expect(await balance()).toBe(before - 2000);
  });

  it("DR26 R608 only the accountant refunds: every other role is 403 and nothing is written", async () => {
    const o = await onItsWay();
    await handBack(o.parcels[0]!, { fault: "gofast", reason: "erreur" });
    const inv = (await invoiceOf(o.id))!;
    await pay(inv.id, 5000);
    const note = await issuedNote(inv.id, 20000);
    for (const [role, who] of Object.entries({
      operations: ops,
      agent,
      customer_service: serviceDesk,
      admin,
    })) {
      const res = await post(
        "/v1/refunds",
        {
          credit_note_id: note,
          amount_millimes: 1,
          method: "cash",
          reference: "X",
          refunded_on: "2026-12-10",
        },
        who.cookie,
      );
      expect([role, res.statusCode]).toEqual([role, 403]);
    }
    expect(
      (await rows("select 1 from gestion.refunds where invoice_id = $1", [inv.id])).length,
    ).toBe(0);
  });

  /** A credit note of the whole freight on an invoice 15000 of which was paid: 15000 can be refunded. */
  async function refundable(): Promise<{ note: string; invoice: string }> {
    const o = await onItsWay();
    await handBack(o.parcels[0]!, { fault: "gofast", reason: "erreur" });
    const inv = (await invoiceOf(o.id))!;
    expect((await pay(inv.id, 15000)).statusCode).toBe(201);
    return { note: await issuedNote(inv.id, 20000), invoice: inv.id as string };
  }
  const refundState = async (invoice: string) => ({
    refunds: (await rows("select 1 from gestion.refunds where invoice_id = $1", [invoice])).length,
    due: (await due(invoice)).due_millimes as string,
    audit: (await rows("select 1 from gestion.audit_events where entity = 'refund'")).length,
  });
  const loseKey = async (key: string) =>
    expect(
      (await q("delete from core.idempotency_keys where scope like '%|' || $1", [key])).rowCount,
    ).toBe(1);

  const read = async (invoice: string, cookie: string = accountant.cookie) =>
    (await app.inject({
      method: "GET",
      url: `/v1/invoices/${invoice}/refunds`,
      remoteAddress: "10.34.0.9",
      headers: cookie ? { cookie: `session=${cookie}` } : {},
    })) as unknown as { statusCode: number; json: () => Json };
  /** The 200 answer, checked against the contract's schema. */
  async function refundsOf(invoice: string): Promise<{ refundable: Json[]; items: Json[] }> {
    const res = await read(invoice);
    expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
    expect(matchesContract("/v1/invoices/{id}/refunds", 200, res.json(), "get")).toBe(true);
    return res.json() as { refundable: Json[]; items: Json[] };
  }
  const amounts = async (invoice: string) =>
    (await refundsOf(invoice)).refundable.map((n) => [n.credit_note_id, n.refundable_millimes]);
  /** An invoice of the whole freight (20000), no return fee, with `paid` paid on it (0: nothing). */
  async function billed(paid: number): Promise<string> {
    const o = await onItsWay();
    await handBack(o.parcels[0]!, { fault: "gofast", reason: "erreur" });
    const inv = (await invoiceOf(o.id))!;
    if (paid > 0) expect((await pay(inv.id, paid)).statusCode).toBe(201);
    return inv.id as string;
  }
  const refused = async (note: string, amount: number) => {
    const res = await refund(note, amount);
    expect([res.statusCode, res.json().error?.fields]).toEqual([
      422,
      [{ name: "amount_millimes", reason: "exceedsRefundable" }],
    ]);
  };

  it("R601 R606 R803 a lost order paid at pickup: the freight is invoiced and paid by the driver's cash, then credited and refunded in full (PROVISIONAL)", async () => {
    const o = await onItsWay({ paymentMode: "cashPickup", parcels: ["in_transit"] });
    const driver = await account(testDb, "driver");
    const mission = await seedMission(testDb, o.id, driver, { kind: "pickup" });
    await asApp(
      testDb,
      { user: driver, role: "driver" },
      "select gestion.record_cash_collection($1::uuid, '2026-12-10T08:00:00Z', null)",
      [mission],
    );
    const declared = await post(
      `/v1/parcels/${o.parcels[0]}/loss-declarations`,
      { from: "in_transit", reason: "introuvable" },
      agent.cookie,
    );
    expect(declared.statusCode, JSON.stringify(declared.json())).toBe(201);
    const validated = await post(
      `/v1/loss-declarations/${declared.json().id}/validate`,
      { from: "in_transit" },
      ops.cookie,
    );
    expect(validated.statusCode, JSON.stringify(validated.json())).toBe(200);
    expect(await orderStatus(o.id)).toBe("lost");

    const inv = (await invoiceOf(o.id))!;
    expect(inv).toMatchObject({ total_millimes: "20000" });
    expect((await lines(inv.id)).map((l) => [l.kind, l.net_millimes])).toEqual([
      ["freight", "20000"],
    ]);
    expect(await due(inv.id)).toEqual({ due_millimes: "0", status: "paid" });
    expect(
      await rows(
        "select source, amount_millimes from gestion.payments where invoice_id = $1 and canceled_at is null",
        [inv.id],
      ),
    ).toEqual([{ source: "cashSession", amount_millimes: "20000" }]);

    const note = await issuedNote(inv.id, 20000);
    expect(await amounts(inv.id)).toEqual([[note, 20000]]);
    const done = await refund(note, 20000);
    expect(done.statusCode, JSON.stringify(done.json())).toBe(201);
    expect(await due(inv.id)).toEqual({ due_millimes: "0", status: "paid" });
    expect((await amounts(inv.id)).reduce((n, [, a]) => n + Number(a), 0)).toBe(0);
    await refused(note, 1);

    // The books: the customer, the revenue and the cash to allocate all net to zero.
    const balances = await rows(
      `select account, sum(debit - credit)::int as v from gestion.accounting_lines('-infinity', '2999-12-31')
        where (invoice_id = $1 or entry_id = 'freightCollected:' || (select id from gestion.cash_entries where order_id = $2))
          and account in ('customers', 'revenue', 'cashToAllocate')
        group by account order by account`,
      [inv.id, o.id],
    );
    expect(balances).toEqual([
      { account: "cashToAllocate", v: 0 },
      { account: "customers", v: 0 },
      { account: "revenue", v: 0 },
    ]);
    // one e-invoice file for the invoice and one for the credit note
    expect(
      await rows(
        "select invoice_id, credit_note_id from gestion.ttn_submissions where invoice_id = $1 or credit_note_id = $2 order by invoice_id",
        [inv.id, note],
      ),
    ).toEqual([
      { invoice_id: inv.id, credit_note_id: null },
      { invoice_id: null, credit_note_id: note },
    ]);
  });

  it("R606 DR26 no issued credit note: both lists are empty; an unknown invoice is 404", async () => {
    const invoice = await billed(20000);
    expect(await refundsOf(invoice)).toEqual({ refundable: [], items: [] });
    const unknown = await read(randomUUID());
    expect([unknown.statusCode, unknown.json().error.code]).toEqual([404, "NOT_FOUND"]);
  });

  it("R606 DR26 an issued credit note on an invoice nobody paid: refundable 0, and a refund of 1 is refused", async () => {
    const invoice = await billed(0);
    const note = await issuedNote(invoice, 5000);
    expect(await amounts(invoice)).toEqual([[note, 0]]);
    await refused(note, 1);
    expect((await refundsOf(invoice)).items).toEqual([]);
  });

  it("R606 R608 DR26 a paid invoice: only the issued note is listed, what is announced is what is accepted, and each refund is listed newest first", async () => {
    const invoice = await billed(20000);
    const note = await issuedNote(invoice, 8000);
    const proposed = await propose(invoice, 1000);
    expect(proposed.statusCode).toBe(201);
    const approved = (await propose(invoice, 2000)).json().id as string;
    expect((await post(`/v1/credit-notes/${approved}/approve`, {}, ops.cookie)).statusCode).toBe(
      200,
    );
    const first = await refundsOf(invoice);
    const number = (await rows("select number from gestion.credit_notes where id = $1", [note]))[0]!
      .number as string;
    expect(first).toEqual({
      refundable: [{ credit_note_id: note, credit_note_number: number, refundable_millimes: 8000 }],
      items: [],
    });
    const settled = { due_millimes: "0", status: "paid" };
    expect(await due(invoice)).toEqual(settled);

    await refused(note, 8001);
    expect((await refundsOf(invoice)).items).toEqual([]);

    expect((await refund(note, 3000, { reference: "VIR-ZA1-A" })).statusCode).toBe(201);
    const partial = await refundsOf(invoice);
    expect(partial.items).toEqual([
      expect.objectContaining({
        credit_note_id: note,
        credit_note_number: number,
        invoice_id: invoice,
        amount_millimes: 3000,
        method: "transfer",
        reference: "VIR-ZA1-A",
        refunded_on: "2026-12-10",
        entered_by: expect.objectContaining({ id: accountant.id }),
      }),
    ]);
    expect(await amounts(invoice)).toEqual([[note, 5000]]);
    expect(await due(invoice)).toEqual(settled);

    // a later instant of the API clock, so the order of the list does not hang on the ids
    clock.now += 1000;
    try {
      expect((await refund(note, 5000, { reference: "VIR-ZA1-B" })).statusCode).toBe(201);
    } finally {
      clock.now -= 1000;
    }
    expect((await refundsOf(invoice)).items.map((r) => r.reference)).toEqual([
      "VIR-ZA1-B",
      "VIR-ZA1-A",
    ]);
    expect(await amounts(invoice)).toEqual([[note, 0]]);
    expect(await due(invoice)).toEqual(settled);
    await refused(note, 1);
  });

  it("R606 DR26 two issued notes share the overpaid amount, oldest first: each shows min(own rest, overpaid), and refunding one lowers the other", async () => {
    // 12000 paid of 20000, credited 8000 + 6000: the customer owes 6000 and paid 6000 too much
    const invoice = await billed(12000);
    const n1 = await issuedNote(invoice, 8000);
    const n2 = await issuedNote(invoice, 6000);
    expect(await amounts(invoice)).toEqual([
      [n1, 6000],
      [n2, 6000],
    ]);
    expect((await refund(n2, 4000)).statusCode).toBe(201);
    expect(await amounts(invoice)).toEqual([
      [n1, 2000],
      [n2, 2000],
    ]);
    await refused(n1, 2001);
  });

  it("R606 DR26 a canceled payment no longer counts", async () => {
    const invoice = await billed(0);
    const paid = await pay(invoice, 20000);
    const note = await issuedNote(invoice, 8000);
    expect(await amounts(invoice)).toEqual([[note, 8000]]);
    const canceled = await post(
      `/v1/payments/${paid.json().id}/cancel`,
      { reason: "saisie en double" },
      accountant.cookie,
    );
    expect(canceled.statusCode, JSON.stringify(canceled.json())).toBe(200);
    expect(await amounts(invoice)).toEqual([[note, 0]]);
    await refused(note, 1);
  });

  it("R202 DR26 a replay of the same Idempotency-Key leaves one refund in the list", async () => {
    const invoice = await billed(20000);
    const note = await issuedNote(invoice, 8000);
    const key = randomUUID();
    expect((await refund(note, 1000, {}, key)).statusCode).toBe(201);
    expect((await refund(note, 1000, {}, key)).statusCode).toBe(201);
    expect((await refundsOf(invoice)).items).toHaveLength(1);
    expect(await amounts(invoice)).toEqual([[note, 7000]]);
  });

  it("DR26 only the accountant reads the refunds: other staff and a customer are 403, no session 401, and the definer refuses another stored role", async () => {
    const invoice = await billed(20000);
    const others: Record<string, Who> = {
      operations: ops,
      agent,
      customer_service: serviceDesk,
      admin,
      management: await person("management"),
      logistics: await person("logistics"),
      cashier: await person("cashier"),
      hr: await person("hr"),
      individual: await person("individual"),
    };
    for (const [role, who] of Object.entries(others)) {
      expect([role, (await read(invoice, who.cookie)).statusCode]).toEqual([role, 403]);
      // the role the request claims does not help: the definer reads the stored one
      await expectDbError(
        appDb.withActor({ userId: who.id, accountId: who.id, role: "accountant" }, (tx) =>
          tx.execute(sql`select gestion.invoice_refunds(${invoice}::uuid)`),
        ),
        /forbidden/,
      );
    }
    expect((await read(invoice, "")).statusCode).toBe(401);
  });

  it("R202 DR26 complete() failing after the commit: 201 with the refund, and the same key never makes a second row after the 5 minute lock", async () => {
    const { note, invoice } = await refundable();
    const key = randomUUID();
    store.failComplete = true;
    try {
      const one = await refund(note, 5000, {}, key);
      expect(one.statusCode, JSON.stringify(one.json())).toBe(201);
      storeClock.ahead = 300_001;
      const two = await refund(note, 5000, {}, key);
      expect([two.statusCode, two.json().id]).toEqual([201, one.json().id]);
      expect((await refundState(invoice)).refunds).toBe(1);
    } finally {
      store.failComplete = false;
      storeClock.ahead = 0;
    }
  });

  for (const [what, amount] of [
    ["a partial refund", 5000],
    ["all that can be refunded", 15000],
  ] as const)
    it(`R202 DR26 the key row lost, the same refund again (${what}): 201, the same refund, one row, due and audit unchanged`, async () => {
      const { note, invoice } = await refundable();
      const key = randomUUID();
      const one = await refund(note, amount, {}, key);
      expect(one.statusCode, JSON.stringify(one.json())).toBe(201);
      const before = await refundState(invoice);
      await loseKey(key);
      const two = await refund(note, amount, { reference: "  VIR-INV4 " }, key);
      expect([two.statusCode, two.json()]).toEqual([201, one.json()]);
      expect(await refundState(invoice)).toEqual(before);
    });

  it("R202 DR26 the key row lost, the same key with another amount: 409 KEY_REUSED, nothing written; another key refunds again", async () => {
    const { note, invoice } = await refundable();
    const key = randomUUID();
    expect((await refund(note, 5000, {}, key)).statusCode).toBe(201);
    const before = await refundState(invoice);
    await loseKey(key);
    const other = await refund(note, 4000, {}, key);
    expect([other.statusCode, other.json().error?.code]).toEqual([409, "KEY_REUSED"]);
    expect(await refundState(invoice)).toEqual(before);
    expect((await refund(note, 5000)).statusCode).toBe(201);
    expect((await refundState(invoice)).refunds).toBe(2);
  });

  it("R202 24 h later the key of a refund may be used again, before any purge", async () => {
    const { note, invoice } = await refundable();
    const key = randomUUID();
    const one = await refund(note, 5000, {}, key);
    const started = clock.now;
    clock.now += 24 * 3_600_000 + 1000;
    try {
      const two = await refund(note, 5000, {}, key);
      expect(two.statusCode, JSON.stringify(two.json())).toBe(201);
      expect(two.json().id).not.toBe(one.json().id);
      expect((await refundState(invoice)).refunds).toBe(2);
    } finally {
      clock.now = started;
    }
  });
});

describe("RV-21 RV-23 R608: the tables and their CHECKs", () => {
  async function refundRow(): Promise<{ note: string; invoice: string }> {
    const o = await onItsWay();
    await handBack(o.parcels[0]!, { fault: "gofast", reason: "erreur" });
    const inv = (await invoiceOf(o.id))!;
    await post(
      "/v1/payments",
      {
        invoice_id: inv.id,
        amount_millimes: 5000,
        method: "cash",
        reference: "R",
        paid_on: "2026-12-09",
      },
      accountant.cookie,
    );
    const note = (
      await q(
        `insert into gestion.credit_notes (invoice_id, total_millimes, reason, proposed_by, proposed_at) values ($1, 20000, 'x', $2, now()) returning id`,
        [inv.id, serviceDesk.id],
      )
    ).rows[0].id as string;
    await q(
      "update gestion.credit_notes set status = 'approved', approved_by = $2, approved_at = now() where id = $1",
      [note, ops.id],
    );
    await q(
      `update gestion.credit_notes set status = 'issued', issued_by = $2, issued_at = now(), number = 'AV-2026-' || lpad((floor(random() * 9000000) + 1000000)::text, 7, '0') where id = $1`,
      [note, admin.id],
    );
    return { note, invoice: inv.id as string };
  }
  const insert = (
    r: { note: string; invoice: string },
    over: Partial<Record<string, unknown>> = {},
  ) => {
    const v = {
      amount: 100,
      method: "cash",
      reference: "REF",
      on: "2026-12-10",
      by: accountant.id,
      at: "2026-12-10T09:00:00Z",
      ...over,
    };
    return q(
      "insert into gestion.refunds (credit_note_id, invoice_id, amount_millimes, method, reference, refunded_on, entered_by, entered_at) values ($1, $2, $3, $4, $5, $6, $7, $8)",
      [r.note, r.invoice, v.amount, v.method, v.reference, v.on, v.by, v.at],
    );
  };

  it("R608 RV-23 a refund of 0, an unknown method, a blank or NULL reference, a NULL method or date or actor is refused by the table", async () => {
    const r = await refundRow();
    for (const over of [{ amount: 0 }, { amount: -5 }, { method: "bitcoin" }, { reference: "  " }])
      await expect(insert(r, over), JSON.stringify(over)).rejects.toMatchObject({ code: "23514" });
    for (const over of [
      { amount: null },
      { method: null },
      { reference: null },
      { on: null },
      { by: null },
      { at: null },
    ])
      await expect(insert(r, over), JSON.stringify(over)).rejects.toMatchObject({ code: "23502" });
    await insert(r);
  });

  it("R608 a refund is append-only: UPDATE, DELETE and TRUNCATE are refused, for the superuser too", async () => {
    const r = await refundRow();
    await insert(r);
    await expect(q("update gestion.refunds set amount_millimes = 1")).rejects.toThrow(
      /never changes/,
    );
    await expect(q("delete from gestion.refunds")).rejects.toThrow(/never changes/);
    // 0098: entry_keys references the refunds, so a lone TRUNCATE is refused by the foreign key (0A000); with CASCADE the guard answers
    expect(await codeOf(q("truncate gestion.refunds"))).toBe("0A000");
    await expect(q("truncate gestion.refunds cascade")).rejects.toThrow(/never changes/);
    expect(
      (
        await rows("select amount_millimes from gestion.refunds where invoice_id = $1", [r.invoice])
      ).map((x) => x.amount_millimes),
    ).toEqual(["100"]);
  });

  it("RV-21 the app login reads refunds only as the accountant (RLS) and never writes them; the definer refuses another stored role (42501)", async () => {
    const r = await refundRow();
    await insert(r);
    const acc = { user: accountant.id, role: "accountant" };
    expect(
      (
        await asApp(testDb, acc, "select id from gestion.refunds where invoice_id = $1", [
          r.invoice,
        ])
      ).length,
    ).toBe(1);
    expect(
      (await asApp(testDb, { user: ops.id, role: "operations" }, "select id from gestion.refunds"))
        .length,
    ).toBe(0);
    expect((await asApp(testDb, null, "select id from gestion.refunds")).length).toBe(0);
    for (const sql of [
      `insert into gestion.refunds (credit_note_id, invoice_id, amount_millimes, method, reference, refunded_on, entered_by, entered_at) values ('${r.note}', '${r.invoice}', 1, 'cash', 'x', '2026-12-10', '${accountant.id}', now())`,
      "update gestion.refunds set amount_millimes = 1",
      "delete from gestion.refunds",
    ])
      expect(await codeOf(asApp(testDb, acc, sql)), sql.slice(0, 30)).toBe("42501");
    // the definer called straight, with the role stored for the session user: not the accountant
    expect(
      await codeOf(
        asApp(
          testDb,
          { user: ops.id, role: "accountant" },
          "select gestion.create_refund($1, 1, 'cash', 'x', '2026-12-10', now())",
          [r.note],
        ),
      ),
    ).toBe("42501");
    expect(
      await codeOf(
        asApp(
          testDb,
          null,
          "select gestion.create_refund($1, 1, 'cash', 'x', '2026-12-10', now())",
          [r.note],
        ),
      ),
    ).toBe("42501");
    expect(
      (await rows("select 1 from gestion.refunds where invoice_id = $1", [r.invoice])).length,
    ).toBe(1);
  });

  it("RV-23 orders.return_fee_millimes: 0 passes, NULL and a negative fee are refused (0107); parcels.return_fault: NULL, none and gofast pass on a returned parcel, another word or a fault on a parcel that is not returned is refused", async () => {
    const o = await onItsWay({ parcels: ["returning", "in_transit"] });
    await expect(
      q("update core.orders set return_fee_millimes = null where id = $1", [o.id]),
    ).rejects.toMatchObject({ code: "23502" });
    await q("update core.orders set return_fee_millimes = 0 where id = $1", [o.id]);
    await expect(
      q("update core.orders set return_fee_millimes = -1 where id = $1", [o.id]),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      q("update core.parcels set return_fault = 'none' where id = $1", [o.parcels[1]]),
    ).rejects.toMatchObject({ code: "23514" });
    await q("update core.parcels set status = 'returned', return_fault = 'gofast' where id = $1", [
      o.parcels[0],
    ]);
    await expect(
      q("update core.parcels set return_fault = 'sender' where id = $1", [o.parcels[0]]),
    ).rejects.toMatchObject({ code: "23514" });
    await q("update core.parcels set return_fault = null where id = $1", [o.parcels[0]]);
  });

  it("R504 RV-21 the fee of an order is filled by the database at creation and the app login cannot write it", async () => {
    const o = await onItsWay();
    expect(
      (await rows("select return_fee_millimes as f from core.orders where id = $1", [o.id]))[0]!.f,
    ).toBe("5000");
    expect(
      await codeOf(
        asApp(
          testDb,
          { user: priv.owner, role: "individual" },
          "update core.orders set return_fee_millimes = 0 where id = $1",
          [o.id],
        ),
      ),
    ).toBe("42501");
  });

  it("RV-04 the hand-back definer called straight refuses what only the route may send: another from, a fault out of the list, no reason for gofast, an order outcome it cannot produce (nothing written)", async () => {
    const o = await onItsWay({ parcels: ["returning", "in_transit"] });
    const call = (from: string, orderTo: string, fault: string, reason: string | null) =>
      codeOf(
        asApp(
          testDb,
          { user: ops.id, role: "operations" },
          "select core.hand_back_parcel($1, $2, 'in_transit', $3, $4, $5, now())",
          [o.parcels[0], from, orderTo, fault, reason],
        ),
      );
    expect(await call("at_depot", "in_transit", "none", null)).toBe("22023");
    expect(await call("returning", "in_transit", "other", null)).toBe("22023");
    expect(await call("returning", "in_transit", "gofast", "  ")).toBe("22023");
    expect(await call("returning", "in_transit", "gofast", null)).toBe("22023");
    expect(await call("returning", "lost", "none", null)).toBe("22023");
    expect(await call("returning", "delivered", "none", null)).toBe("22023");
    // a customer is refused by the lock (the order's actor), a stale order state is a 40001
    expect(
      await codeOf(
        asApp(
          testDb,
          { user: priv.owner, role: "individual" },
          "select core.hand_back_parcel($1, 'returning', 'in_transit', 'in_transit', 'none', null, now())",
          [o.parcels[0]],
        ),
      ),
    ).not.toBe("ok");
    expect(
      await codeOf(
        asApp(
          testDb,
          { user: ops.id, role: "operations" },
          "select core.hand_back_parcel($1, 'returning', 'confirmed', 'confirmed', 'none', null, now())",
          [o.parcels[0]],
        ),
      ),
    ).toBe("40001");
    expect(
      (
        await rows("select status, return_fault from core.parcels where id = $1", [o.parcels[0]])
      )[0],
    ).toEqual({ status: "returning", return_fault: null });
    expect(
      (await rows("select 1 from core.return_charges where order_id = $1", [o.id])).length,
    ).toBe(0);
  });
});

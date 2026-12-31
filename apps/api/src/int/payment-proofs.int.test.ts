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
import { fileOf, multipartForm } from "../contact/multipart-form.ts";
import { Db } from "../db/index.ts";
import { MemoryFileStore } from "../files/file-store.ts";
import { SAMPLES } from "../files/samples.ts";
import { EICAR, FakeScanner } from "../files/scan.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { bundledSpecPath } from "../http/spec.ts";
import { paymentsOptions } from "../payments/wiring.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { account, asApp, individual, seedMission, seedOrder } from "./cash-seed.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// INV5 (FIN-05, DR26): the proof of a payment over HTTP, against a real database and Redis, with an in-memory object store and a fake scanner.
// The accountant attaches one pdf, jpeg or png to a payment, never replaced; she reads it back. Scenario IDs: FIN-05, DR26, R608, R202.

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

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
const files = new MemoryFileStore();
const scanner = new FakeScanner();
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(auth, paymentsOptions({ db: appDb, proofs: { files, scanner } }));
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
type Res = {
  statusCode: number;
  json: () => Json;
  rawPayload: Buffer;
  headers: Record<string, any>;
};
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
const matchesContract = (path: string, method: "get" | "post", status: number, body: unknown) => {
  const validate = ajv.compile({
    ...deref(spec.paths[path][method].responses[String(status)]).content["application/json"].schema,
    components: spec.components,
  });
  const ok = validate(body);
  if (!ok) console.error(JSON.stringify(validate.errors, null, 1));
  return ok as boolean;
};
const auth = (cookie?: string) => (cookie ? { cookie: `session=${cookie}`, origin: ORIGIN } : {});
const get = (url: string, cookie?: string) =>
  app.inject({
    method: "GET",
    url,
    remoteAddress: "10.34.0.1",
    headers: auth(cookie),
  }) as unknown as Promise<Res>;
const post = (url: string, body: unknown, cookie?: string) =>
  app.inject({
    method: "POST",
    url,
    remoteAddress: "10.34.0.1",
    payload: body as object,
    headers: { ...auth(cookie), "idempotency-key": randomUUID() },
  }) as unknown as Promise<Res>;
type Part = { bytes: Buffer; type: string; filename?: string };
const upload = (
  paymentId: string,
  cookie: string | undefined,
  part: Part | null,
  key = randomUUID(),
) => {
  const form = multipartForm(
    {},
    part ? [{ filename: part.filename ?? "justificatif", type: part.type, bytes: part.bytes }] : [],
  );
  return app.inject({
    method: "POST",
    url: `/v1/payments/${paymentId}/proof`,
    remoteAddress: "10.34.0.1",
    payload: form.payload,
    headers: { ...auth(cookie), ...form.headers, "idempotency-key": key },
  }) as unknown as Promise<Res>;
};
const pdf = (size = 3_000): Part => ({
  bytes: fileOf(SAMPLES["application/pdf"], size),
  type: "application/pdf",
});
const png = (size = 2_000): Part => ({
  bytes: fileOf(SAMPLES["image/png"], size),
  type: "image/png",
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

let accountant: Who;
let priv: Awaited<ReturnType<typeof individual>>;
beforeAll(async () => {
  accountant = await person("accountant");
  priv = await individual(testDb);
});
/** A payment of the accountant, entered over HTTP against a fresh invoice. */
async function payment(): Promise<string> {
  const order = await seedOrder(testDb, {} as never, priv, { segment: "b2c", total: 12000 });
  await q("update core.orders set status = 'delivered' where id = $1", [order.id]);
  const invoice = (
    await q("select id from gestion.invoices where source_order_id = $1", [order.id])
  ).rows[0].id as string;
  const made = await post(
    "/v1/payments",
    {
      invoice_id: invoice,
      amount_millimes: 5000,
      method: "transfer",
      reference: "VIR-FAKE-5",
      paid_on: "2026-12-09",
    },
    accountant.cookie,
  );
  expect(made.statusCode, JSON.stringify(made.json())).toBe(201);
  return made.json().id as string;
}
/** The platform's payment of the cash a driver collected (source cashSession): there is no paper. */
async function cashSessionPayment(): Promise<string> {
  const driver = await account(testDb, "driver");
  const o = await seedOrder(testDb, {} as never, priv, {
    segment: "b2c",
    paymentMode: "cashPickup",
    total: 5000,
  });
  const mission = await seedMission(testDb, o.id, driver, { kind: "pickup" });
  await asApp(
    testDb,
    { user: driver, role: "driver" },
    "select gestion.record_cash_collection($1::uuid, $2::timestamptz, null) as r",
    [mission, "2026-12-10T09:00:00Z"],
  );
  await q("update core.orders set status = 'delivered' where id = $1", [o.id]);
  return (
    await q(
      `select p.id from gestion.payments p join gestion.invoices i on i.id = p.invoice_id where i.source_order_id = $1 and p.source = 'cashSession'`,
      [o.id],
    )
  ).rows[0].id as string;
}
const proofRows = async (payment?: string) =>
  Number(
    (
      await q(
        "select count(*) as n from gestion.payment_proofs where $1::uuid is null or payment_id = $1",
        [payment ?? null],
      )
    ).rows[0].n,
  );
const reason = (r: Res) => [r.statusCode, r.json().error?.code, r.json().error?.fields?.[0]];

describe("FIN-05 DR26: the proof of a payment", () => {
  it("FIN-05 DR26: the accountant attaches a pdf proof and reads it back", async () => {
    const id = await payment();
    const before = await get(
      `/v1/payments?invoice_id=${(await q("select invoice_id from gestion.payments where id = $1", [id])).rows[0].invoice_id}`,
      accountant.cookie,
    );
    expect(before.json().items[0].proof).toBeNull();
    const part = pdf();
    const res = await upload(id, accountant.cookie, part);
    expect(res.statusCode, res.rawPayload.toString()).toBe(201);
    expect(matchesContract("/v1/payments/{id}/proof", "post", 201, res.json())).toBe(true);
    expect(res.json()).toMatchObject({
      id,
      proof: {
        content_type: "application/pdf",
        size_bytes: part.bytes.length,
        uploaded_by: { id: accountant.id },
      },
    });
    const read = await get(`/v1/payments/${id}/proof`, accountant.cookie);
    expect(read.statusCode).toBe(200);
    expect(read.headers["content-type"]).toBe("application/pdf");
    expect(read.headers["cache-control"]).toBe("private, no-store");
    expect(read.headers["content-disposition"]).toBe(
      `attachment; filename="payment-${id}.pdf"; filename*=UTF-8''payment-${id}.pdf`,
    );
    expect(read.rawPayload.equals(part.bytes)).toBe(true);
    // the payment list now shows `proof`
    const list = await get("/v1/payments", accountant.cookie);
    expect(matchesContract("/v1/payments", "get", 200, list.json())).toBe(true);
    expect(list.json().items.find((p: Json) => p.id === id).proof).toEqual(res.json().proof);
    // the object sits under the prefix of the proofs, and the audit trail has the line
    const key = (await q("select file_key from gestion.payment_proofs where payment_id = $1", [id]))
      .rows[0].file_key as string;
    expect(key).toMatch(/^payment-proofs\//);
    expect(
      Number(
        (
          await q(
            "select count(*) as n from gestion.audit_events where action = 'paymentProofAttached' and entity_id = $1",
            [id],
          )
        ).rows[0].n,
      ),
    ).toBe(1);
  });

  it("FIN-05 DR26: a png is taken, and a canceled payment still takes a proof", async () => {
    const id = await payment();
    expect(
      (await post(`/v1/payments/${id}/cancel`, { reason: "chèque rejeté" }, accountant.cookie))
        .statusCode,
    ).toBe(200);
    const res = await upload(id, accountant.cookie, png());
    expect(res.statusCode, res.rawPayload.toString()).toBe(201);
    expect(res.json()).toMatchObject({ status: "canceled", proof: { content_type: "image/png" } });
  });

  it("FIN-05 DR26: a type that is not pdf, jpeg or png (read from the bytes, not the declared one) is 400 invalidType, nothing stored", async () => {
    const id = await payment();
    const objects = files.objects.size;
    for (const bytes of [
      SAMPLES["image/webp"],
      Buffer.from("hello"),
      SAMPLES["application/pdf"].subarray(1),
    ]) {
      const r = await upload(id, accountant.cookie, { bytes, type: "application/pdf" });
      expect(reason(r)).toEqual([
        400,
        "VALIDATION_FAILED",
        { name: "file", reason: "invalidType" },
      ]);
    }
    expect(await proofRows(id)).toBe(0);
    expect(files.objects.size).toBe(objects);
  });

  it("FIN-05 DR26: a file over 5 MB is 400 tooLarge, no file is 400 required, nothing stored", async () => {
    const id = await payment();
    const big = await upload(id, accountant.cookie, pdf(5 * 1024 * 1024 + 1));
    expect(reason(big)).toEqual([400, "VALIDATION_FAILED", { name: "file", reason: "tooLarge" }]);
    const none = await upload(id, accountant.cookie, null);
    expect(none.statusCode).toBe(400);
    expect(await proofRows(id)).toBe(0);
    // exactly 5 MB is taken
    expect((await upload(id, accountant.cookie, pdf(5 * 1024 * 1024))).statusCode).toBe(201);
  });

  it("FIN-05 DR26: an unknown payment is 404, before the scan and the store", async () => {
    const scanned = scanner.scanned.length;
    const objects = files.objects.size;
    const r = await upload(randomUUID(), accountant.cookie, pdf());
    expect([r.statusCode, r.json().error?.code]).toEqual([404, "NOT_FOUND"]);
    expect(scanner.scanned.length).toBe(scanned);
    expect(files.objects.size).toBe(objects);
  });

  it("FIN-05 DR26: a second proof is 409 proofExists, the first stays and nothing more is stored", async () => {
    const id = await payment();
    const first = await upload(id, accountant.cookie, pdf());
    expect(first.statusCode).toBe(201);
    const objects = files.objects.size;
    const second = await upload(id, accountant.cookie, png());
    expect(reason(second)).toEqual([
      409,
      "STATE_CONFLICT",
      { name: "proof", reason: "proofExists" },
    ]);
    expect(files.objects.size).toBe(objects);
    expect((await get(`/v1/payments/${id}/proof`, accountant.cookie)).headers["content-type"]).toBe(
      "application/pdf",
    );
  });

  it("FIN-05 DR26: the payment of a cash session has no paper: 422 cashSessionPayment", async () => {
    const id = await cashSessionPayment();
    const r = await upload(id, accountant.cookie, pdf());
    expect(reason(r)).toEqual([
      422,
      "RULE_REFUSED",
      { name: "file", reason: "cashSessionPayment" },
    ]);
    expect(await proofRows(id)).toBe(0);
  });

  it("FIN-05 DR26: a file the scan refuses is 422 infected, nothing stored", async () => {
    const id = await payment();
    const objects = files.objects.size;
    const bytes = Buffer.concat([SAMPLES["application/pdf"], Buffer.from(EICAR)]);
    const r = await upload(id, accountant.cookie, { bytes, type: "application/pdf" });
    expect(reason(r)).toEqual([422, "RULE_REFUSED", { name: "file", reason: "infected" }]);
    expect(files.objects.size).toBe(objects);
    expect((await get(`/v1/payments/${id}/proof`, accountant.cookie)).statusCode).toBe(404);
  });

  it("T59 FIN-05 DR26: the scan down and the store down are 503 naming their cause, nothing stored; sent again it works", async () => {
    const id = await payment();
    scanner.down = true;
    try {
      const r = await upload(id, accountant.cookie, pdf());
      expect(reason(r)).toEqual([
        503,
        "PROVIDER_UNAVAILABLE",
        { name: "file", reason: "scanUnavailable" },
      ]);
    } finally {
      scanner.down = false;
    }
    files.down = true;
    try {
      const r = await upload(id, accountant.cookie, pdf());
      expect(reason(r)).toEqual([
        503,
        "PROVIDER_UNAVAILABLE",
        { name: "file", reason: "storeUnavailable" },
      ]);
    } finally {
      files.down = false;
    }
    expect(await proofRows(id)).toBe(0);
    expect((await upload(id, accountant.cookie, pdf())).statusCode).toBe(201);
  });

  it("FIN-05 DR26: the row refused after the put deletes the object (no orphan)", async () => {
    const id = await payment();
    const objects = files.objects.size;
    // a proof that appears between the dry run and the write: the unique key refuses the insert, the object is removed
    const original = scanner.scan.bind(scanner);
    scanner.scan = async (bytes: Buffer) => {
      await q(
        `insert into gestion.payment_proofs (payment_id, file_key, content_type, size_bytes, uploaded_at, uploaded_by) values ($1, 'payment-proofs/race', 'application/pdf', 10, now(), $2)`,
        [id, accountant.id],
      );
      return original(bytes);
    };
    try {
      const r = await upload(id, accountant.cookie, pdf());
      expect(reason(r)).toEqual([409, "STATE_CONFLICT", { name: "proof", reason: "proofExists" }]);
    } finally {
      scanner.scan = original;
    }
    expect(files.objects.size).toBe(objects);
  });

  it("R202 FIN-05: the same key with the same file answers the first 201 again and stores nothing more; the same key with another file is 409 KEY_REUSED", async () => {
    const id = await payment();
    const key = randomUUID();
    const part = pdf();
    const first = await upload(id, accountant.cookie, part, key);
    expect(first.statusCode).toBe(201);
    const objects = files.objects.size;
    const rows = await proofRows();
    const again = await upload(id, accountant.cookie, part, key);
    expect(again.statusCode).toBe(201);
    expect(again.json()).toEqual(first.json());
    expect(files.objects.size).toBe(objects);
    expect(await proofRows()).toBe(rows);
    const other = await upload(id, accountant.cookie, png(), key);
    expect([other.statusCode, other.json().error?.code]).toEqual([409, "KEY_REUSED"]);
  });

  it("DR26: only the accountant attaches or reads a proof; every other role 403, no session 401, nothing written", async () => {
    const id = await payment();
    expect((await upload(id, accountant.cookie, pdf())).statusCode).toBe(201);
    const rows = await proofRows();
    for (const role of OTHERS) {
      const who = await person(role);
      expect([role, (await upload(id, who.cookie, pdf())).statusCode]).toEqual([role, 403]);
      expect([role, (await get(`/v1/payments/${id}/proof`, who.cookie)).statusCode]).toEqual([
        role,
        403,
      ]);
    }
    expect((await upload(id, undefined, pdf())).statusCode).toBe(401);
    expect((await get(`/v1/payments/${id}/proof`)).statusCode).toBe(401);
    expect(await proofRows()).toBe(rows);
  });

  it("DR26: reading the proof of an unknown payment or of a payment with no proof is 404", async () => {
    const id = await payment();
    expect((await get(`/v1/payments/${id}/proof`, accountant.cookie)).statusCode).toBe(404);
    expect((await get(`/v1/payments/${randomUUID()}/proof`, accountant.cookie)).statusCode).toBe(
      404,
    );
    expect((await get(`/v1/payments/not-a-uuid/proof`, accountant.cookie)).statusCode).toBe(400);
  });

  it("R608 FIN-05: the proof is append-only: not even the owner changes or deletes it", async () => {
    const id = await payment();
    expect((await upload(id, accountant.cookie, pdf())).statusCode).toBe(201);
    await expect(
      q("update gestion.payment_proofs set size_bytes = 5 where payment_id = $1", [id]),
    ).rejects.toThrow(/never changed or deleted/);
    await expect(
      q("delete from gestion.payment_proofs where payment_id = $1", [id]),
    ).rejects.toThrow(/never changed or deleted/);
    await expect(q("truncate gestion.payment_proofs")).rejects.toThrow(/never changed or deleted/);
  });
});

/* eslint-disable @typescript-eslint/no-explicit-any */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { PDFDocument } from "@cantoo/pdf-lib";
import { DRIVER_APPLICATION_KINDS, MAX_ATTACHMENT_BYTES } from "@fastgo/domain";
import { Logger } from "@nestjs/common";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { parse } from "yaml";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { FakeCaptcha } from "../contact/captcha.ts";
import { fileOf, multipartForm } from "../contact/multipart-form.ts";
import { contactOptions } from "../contact/wiring.ts";
import { Db } from "../db/index.ts";
import { UPLOAD_TOKEN_MS } from "../driver-applications/driver-applications.service.ts";
import { driverApplicationsOptions } from "../driver-applications/wiring.ts";
import { driverOptions } from "../driver/wiring.ts";
import { MemoryFileStore } from "../files/file-store.ts";
import { PdfCopies } from "../files/pdf-copies.ts";
import { rebuildPdf } from "../files/pdf-rebuild.ts";
import { pdfOf, SAMPLES } from "../files/samples.ts";
import { EICAR, FakeScanner } from "../files/scan.ts";
import { bundledSpecPath } from "../http/spec.ts";
import { runDriverApplicationErasure, runProofFileErasure } from "../orders/proof-erasure.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { PROVISIONAL } from "../provisional.ts";
import { loseCommitAnswer } from "./flaky-store.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// GH-62 (BO-11, FE-05, DR19): the driver applications over HTTP on a real database, with an in-memory object store, a fake scanner and a
// fake captcha. Fake names, Tunisian-format fake phones.

const ORIGIN = "https://gofast.example";
const SECRET = "s".repeat(40);
const HOUR = 3_600_000;
const ROLES = [
  "individual",
  "merchant",
  "agent",
  "operations",
  "logistics",
  "customer_service",
  "accountant",
  "management",
  "admin",
  "driver",
  "cashier",
  "hr",
] as const;
const READERS: string[] = ["management", "operations", "logistics", "admin"];
const DECIDERS: string[] = ["logistics", "admin"];

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let db: Db;
let workerDb: Db;
let app: NestFastifyApplication;
const files = new MemoryFileStore();
const scanner = new FakeScanner();
const captcha = new FakeCaptcha();
const clock = { now: Date.now() };
const logged: string[] = [];
const ceilings = { ...PROVISIONAL.publicUploadCeilings } as Record<string, number>;

type Json = Record<string, any>;
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const one = async (text: string, values: unknown[] = []) => (await q(text, values)).rows[0] as Json;
const count = async (from: string, values: unknown[] = []) =>
  (await one(`select count(*)::int as n from ${from}`, values)).n as number;

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  db = new Db(testDb.url("fastgo_app"), 6);
  workerDb = new Db(testDb.url("fastgo_worker"), 2);
  const now = () => new Date(clock.now);
  const deps = { db, redis, authSecret: SECRET, totpKey: Buffer.alloc(32, 7), now };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(
    auth,
    driverOptions(deps),
    contactOptions({
      db,
      redis,
      authSecret: SECRET,
      altchaHmacKey: "h".repeat(40),
      files,
      captcha,
    }),
    driverApplicationsOptions({
      db,
      redis,
      authSecret: SECRET,
      altchaHmacKey: "h".repeat(40),
      files,
      scanner,
      captcha,
      now,
      uploadCeilings: ceilings as typeof PROVISIONAL.publicUploadCeilings,
    }),
  );
  app = await createApp(
    { trustProxy: false },
    { ...auth, controllers: merged.controllers, providers: merged.providers },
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
beforeEach(() => {
  clock.now = Date.now() + 60_000;
  files.down = false;
  scanner.down = false;
  Object.assign(ceilings, PROVISIONAL.publicUploadCeilings);
});

type Res = {
  statusCode: number;
  json: () => any;
  body: string;
  rawPayload: Buffer;
  headers: Record<string, any>;
};
type Who = { id: string; cookie: string };
let ipSeq = 0;
const freshIp = () => `10.2.${Math.floor(++ipSeq / 250)}.${ipSeq % 250}`;
const call = (
  method: "GET" | "POST",
  url: string,
  opts: { who?: Who; body?: object; ip?: string } = {},
) =>
  app.inject({
    method,
    url,
    remoteAddress: opts.ip ?? freshIp(),
    payload: opts.body,
    headers: { origin: ORIGIN, ...(opts.who ? { cookie: `session=${opts.who.cookie}` } : {}) },
  }) as unknown as Promise<Res>;
const errorOf = (r: Res) => [r.statusCode, r.json().error?.code, r.json().error?.fields];
const field = (name: string, reason: string) => [{ name, reason }];

let seq = 0;
const phone = () => `+2165${String(4000000 + ++seq)}`;
const answer = () => `ok-${randomUUID()}`;

const start = (ip?: string, altcha: string = answer()) =>
  call("POST", "/v1/driver-application-uploads", { body: { altcha }, ip });
const startToken = async () => {
  const r = await start();
  expect(r.statusCode, r.body).toBe(201);
  return r.json().upload_token as string;
};
type Part = { bytes: Buffer; filename?: string };
const png = (size = 2_000): Part => ({ bytes: fileOf(SAMPLES["image/png"], size) });
const pdf = (size = 3_000): Part => ({ bytes: pdfOf(size) });
/** SEC10: what is stored of a PDF. */
const copyOf = async (bytes: Buffer) => Buffer.from(await rebuildPdf(bytes, 50));
const upload = (token: string, kind: string, parts: Part[] = [png()], ip?: string) => {
  const form = multipartForm(
    { upload_token: token, kind },
    parts.map((p) => ({
      filename: p.filename ?? "Nom Secret.png",
      type: "application/octet-stream",
      bytes: p.bytes,
    })),
  );
  return app.inject({
    method: "POST",
    url: "/v1/driver-application-uploads/documents",
    remoteAddress: ip ?? freshIp(),
    payload: form.payload,
    headers: { origin: ORIGIN, ...form.headers },
  }) as unknown as Promise<Res>;
};
const send = (token: string, over: Json = {}, ip?: string) =>
  call("POST", "/v1/driver-applications", {
    body: {
      upload_token: token,
      full_name: "Walid Candidat",
      phone: "+21655000001",
      vehicle: "moto",
      ...over,
    },
    ip,
  });
async function filled(kinds: readonly string[] = DRIVER_APPLICATION_KINDS) {
  const token = await startToken();
  for (const kind of kinds) {
    const r = await upload(token, kind);
    expect(r.statusCode, r.body).toBe(201);
  }
  return token;
}
const idOf = async (reference: string) =>
  (await one("select id from core.driver_applications where reference = $1", [reference]))
    .id as string;
async function sent(over: Json = {}) {
  const token = await filled();
  const r = await send(token, { phone: phone(), ...over });
  expect(r.statusCode, r.body).toBe(201);
  const reference = r.json().reference as string;
  return { token, reference, id: await idOf(reference) };
}

const accounts = new Map<string, Who>();
async function account(role: string): Promise<Who> {
  const known = accounts.get(role);
  if (known) return known;
  const kind = role === "individual" ? "customer" : role === "merchant" ? "merchant" : "staff";
  const { id } = await one(
    "insert into core.accounts (kind, role, full_name, phone_e164) values ($1, $2, $3, $4) returning id",
    [kind, role, `Compte ${role}`, `+2162072${String(1000 + ++seq)}`],
  );
  if (role === "merchant") {
    const company = await one(
      "insert into core.companies (legal_name) values ('Boutique Test') returning id",
    );
    await q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
      [company.id, id],
    );
  }
  const { v } = await one(
    "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
    [id],
  );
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
  const customer = role === "individual" || role === "merchant";
  const who = {
    id: id as string,
    cookie: await new SessionStore(redis).create(id as string, !customer, v as string, driver),
  };
  accounts.set(role, who);
  return who;
}

const list = (who: Who, query = "") => call("GET", `/v1/driver-applications${query}`, { who });
const get = (who: Who, id: string) => call("GET", `/v1/driver-applications/${id}`, { who });
const doc = (who: Who | undefined, id: string, kind: string) =>
  call("GET", `/v1/driver-applications/${id}/documents/${kind}`, { who });
const accept = (who: Who | undefined, id: string, body: object = {}) =>
  call("POST", `/v1/driver-applications/${id}/accept`, { who, body });
const refuse = (who: Who | undefined, id: string, reason = "Dossier incomplet") =>
  call("POST", `/v1/driver-applications/${id}/refuse`, { who, body: { reason } });
const status = async (id: string) =>
  (await one("select status from core.driver_applications where id = $1", [id])).status as string;
const queued = async () => count("core.outbox where topic = 'file.erase' and processed_at is null");

describe("the lists agree", () => {
  it("FE-05: the contract enum, the domain list and the SQL check name the same documents", async () => {
    const spec = parse(readFileSync(bundledSpecPath(), "utf8")) as Json;
    const kinds = [...DRIVER_APPLICATION_KINDS];
    expect(spec.components.schemas.DriverApplicationKind.enum).toEqual(kinds);
    const { def } = await one(
      "select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'driver_application_files_kind'",
    );
    expect([...String(def).matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1])).toEqual(kinds);
    const { keep } = await one(
      "select extract(epoch from core.driver_application_draft_keep())::int * 1000 as keep",
    );
    expect(keep).toBe(UPLOAD_TOKEN_MS);
    const { src } = await one(
      "select string_agg(prosrc, '') as src from pg_proc where proname = 'add_driver_application_file'",
    );
    expect(src).toContain(
      `v_app.stored_uploads >= ${PROVISIONAL.driverApplicationMaxStoredUploads}`,
    );
    expect(src).toContain(
      `v_held + coalesce(p_size, 0) > ${PROVISIONAL.driverApplicationMaxStoredBytes}`,
    );
  });
});

describe("the whole path", () => {
  it("BO-11 DR19: start, six documents, send, list, open each, accept, then the phone registration", async () => {
    const staff = await account("logistics");
    const number = phone();
    const token = await startToken();
    const bytes: Record<string, Buffer> = {};
    for (const [i, kind] of DRIVER_APPLICATION_KINDS.entries()) {
      const part = i % 2 ? pdf(3_000 + i) : png(2_000 + i);
      bytes[kind] = i % 2 ? await copyOf(part.bytes) : part.bytes;
      const r = await upload(token, kind, [part]);
      expect(r.statusCode, r.body).toBe(201);
      expect(r.json()).toEqual({
        kind,
        content_type: i % 2 ? "application/pdf" : "image/png",
        size_bytes: bytes[kind].length,
      });
    }
    const made = await send(token, { phone: number, full_name: "  Sami Livreur  " });
    expect(made.statusCode, made.body).toBe(201);
    const { reference, received_at } = made.json();
    expect(reference).toMatch(/^CL-\d{4}$/);
    const id = await idOf(reference);

    const page = await list(staff, "?status=received&limit=100");
    expect(page.statusCode, page.body).toBe(200);
    const item = page.json().items.find((x: Json) => x.id === id);
    expect(item).toMatchObject({
      reference,
      status: "received",
      full_name: "Sami Livreur",
      phone: number,
      vehicle: "moto",
      submitted_at: received_at,
      decided_at: null,
      same_phone_count: 0,
    });
    expect(Date.parse(item.erase_at) - Date.parse(received_at)).toBe(90 * 24 * HOUR);

    const detail = (await get(staff, id)).json();
    expect(detail.documents.map((d: Json) => d.kind)).toEqual([...DRIVER_APPLICATION_KINDS]);
    expect(detail).toMatchObject({ refusal_reason: null, decided_by: null, driver_id: null });
    for (const [i, kind] of DRIVER_APPLICATION_KINDS.entries()) {
      const r = await doc(staff, id, kind);
      expect(r.statusCode, r.body).toBe(200);
      expect(r.rawPayload.equals(bytes[kind]!)).toBe(true);
      expect(r.headers["cache-control"]).toBe("private, no-store");
      expect(r.headers["x-content-type-options"]).toBe("nosniff");
      expect(r.headers["content-disposition"]).toContain(
        `attachment; filename="${reference}-${kind}.${i % 2 ? "pdf" : "png"}"`,
      );
    }
    expect(
      await count(
        "gestion.audit_events where action = 'driverApplication.documentRead' and entity_id = $1 and actor_id = $2",
        [id, staff.id],
      ),
    ).toBe(6);

    const done = await accept(staff, id);
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json()).toMatchObject({
      status: "accepted",
      erase_at: null,
      decided_by: { id: staff.id, name: "Compte logistics" },
    });
    const driverId = done.json().driver_id as string;
    // GES-03: the driver's vehicle, of the type applied with; its application papers follow it in the library (documents.int.test.ts)
    const vehicles = await q(
      `select kind, plate, driver_id, application_id, insurance_until, inspection_until, retired_at from core.vehicles
        where driver_id = $1 or application_id = $2`,
      [driverId, id],
    );
    expect(vehicles.rows).toEqual([
      {
        kind: "moto",
        plate: null,
        driver_id: driverId,
        application_id: id,
        insurance_until: null,
        inspection_until: null,
        retired_at: null,
      },
    ]);
    const drivers = await call("GET", "/v1/drivers?limit=100", { who: staff });
    expect(drivers.json().items.find((d: Json) => d.driver_id === driverId)).toMatchObject({
      name: "Sami Livreur",
      phone: number,
      device_platform: null,
      phone_registration_until: null,
      access_closed_at: null,
    });
    const opened = await call("POST", `/v1/drivers/${driverId}/phone-registration`, {
      who: staff,
      body: { phone: number },
    });
    expect(opened.statusCode, opened.body).toBe(200);
    const audit = (
      await q(
        "select action, actor_id, details from gestion.audit_events where entity_id = $1 order by at, action",
        [id],
      )
    ).rows;
    expect(audit.find((a) => a.action === "driverApplication.received")).toMatchObject({
      actor_id: null,
      details: {},
    });
    expect(audit.find((a) => a.action === "driverApplication.accepted")?.details).toEqual({
      driver_id: driverId,
    });
  });

  it("BO-11 DR19: newest first, one page after the other, filtered by status", async () => {
    const staff = await account("admin");
    const first = await sent();
    clock.now += 1_000;
    const second = await sent();
    const page1 = (await list(staff, "?limit=1")).json();
    expect(page1.items[0].id).toBe(second.id);
    const page2 = (await list(staff, `?limit=1&cursor=${page1.next_cursor}`)).json();
    expect(page2.items[0].id).toBe(first.id);
    expect((await refuse(staff, first.id)).statusCode).toBe(200);
    const refused = (await list(staff, "?status=refused&limit=100")).json().items;
    expect(refused.map((x: Json) => x.id)).toContain(first.id);
    expect(refused.every((x: Json) => x.status === "refused")).toBe(true);
    for (const cursor of [
      "nope",
      Buffer.from("2026-13-45T00:00:00.000000Z|x").toString("base64url"),
    ])
      expect(errorOf(await list(staff, `?cursor=${cursor}`))).toEqual([
        400,
        "VALIDATION_FAILED",
        field("cursor", "invalid"),
      ]);
    for (const at of ["2026-13-45T00:00:00.000000Z", "0000-01-01T00:00:00.000000Z"]) {
      const bad = Buffer.from(`${at}|${first.id}`).toString("base64url");
      expect((await list(staff, `?cursor=${bad}`)).statusCode, at).toBe(400);
    }
  });
});

describe("the public can only create", () => {
  it("BO-11 DR19: every read and decision route is 401 with no session and 403 for every other role; a draft is 404", async () => {
    const { id } = await sent();
    const routes = [
      ["GET", "/v1/driver-applications", READERS],
      ["GET", `/v1/driver-applications/${id}`, READERS],
      ["GET", `/v1/driver-applications/${id}/documents/cin`, READERS],
      ["POST", `/v1/driver-applications/${id}/accept`, DECIDERS],
      ["POST", `/v1/driver-applications/${id}/refuse`, DECIDERS],
    ] as const;
    for (const [method, url, allowed] of routes) {
      const body =
        method === "POST" ? (url.endsWith("refuse") ? { reason: "Non" } : {}) : undefined;
      expect((await call(method, url, { body })).statusCode, url).toBe(401);
      for (const role of ROLES) {
        const who = await account(role);
        if (!allowed.includes(role))
          expect((await call(method, url, { who, body })).statusCode, `${role} ${url}`).toBe(403);
        else if (method === "GET")
          expect((await call(method, url, { who })).statusCode, `${role} ${url}`).toBe(200);
      }
    }
    expect(await status(id)).toBe("received");

    const token = await filled();
    const draft = (
      await one("select id from core.driver_applications where token_hash = $1", [
        createHash("sha256").update(token).digest("hex"),
      ])
    ).id as string;
    const admin = await account("admin");
    expect((await get(admin, draft)).statusCode).toBe(404);
    expect((await doc(admin, draft, "cin")).statusCode).toBe(404);
    expect((await accept(admin, draft)).statusCode).toBe(404);
    expect((await refuse(admin, draft)).statusCode).toBe(404);
    const items = (await list(admin, "?limit=100")).json().items;
    expect(items.map((x: Json) => x.id)).not.toContain(draft);
  });

  it("FE-05: the public answers hold the documented keys only; a sent token gives the same reference and nothing else; A cannot touch B", async () => {
    const begun = await start();
    expect(Object.keys(begun.json()).sort()).toEqual(["expires_at", "upload_token"]);
    expect(Date.parse(begun.json().expires_at) - clock.now).toBe(UPLOAD_TOKEN_MS);
    const a = begun.json().upload_token as string;
    const b = await filled(["cin"]);
    const stored = await upload(a, "cin");
    expect(Object.keys(stored.json()).sort()).toEqual(["content_type", "kind", "size_bytes"]);
    // B's document does not count for A.
    const missing = await send(a);
    expect(errorOf(missing)).toEqual([
      422,
      "RULE_REFUSED",
      DRIVER_APPLICATION_KINDS.slice(1).map((k) => ({ name: `documents.${k}`, reason: "missing" })),
    ]);
    for (const kind of DRIVER_APPLICATION_KINDS.slice(1)) await upload(a, kind);
    const filesOfB = await count(
      "core.driver_application_files f join core.driver_applications x on x.id = f.application_id where x.token_hash = $1",
      [createHash("sha256").update(b).digest("hex")],
    );
    expect(filesOfB).toBe(1);
    const first = await send(a, { phone: phone() });
    expect(Object.keys(first.json()).sort()).toEqual(["received_at", "reference"]);
    const before = await count("core.driver_applications");
    clock.now += HOUR;
    const again = await send(a, { phone: phone(), full_name: "Autre Nom", vehicle: "voiture" });
    expect([again.statusCode, again.json()]).toEqual([201, first.json()]);
    expect(await count("core.driver_applications")).toBe(before);
    expect(await count("core.driver_applications where full_name = 'Autre Nom'")).toBe(0);
    expect(errorOf(await upload(a, "cin"))).toEqual([
      422,
      "RULE_REFUSED",
      field("upload_token", "expired"),
    ]);
  });

  it("FE-05: at the database, the app has no table right and every staff definer refuses the stored role, whatever the session says", async () => {
    const { id } = await sent();
    const c = new pg.Client({ connectionString: testDb.url("fastgo_app") });
    await c.connect();
    const tables = [
      "select * from core.driver_applications",
      "insert into core.driver_applications (token_hash, started_at) values (repeat('a', 64), now())",
      "update core.driver_applications set status = 'refused'",
      "delete from core.driver_applications",
      "select * from core.driver_application_files",
      "insert into core.driver_application_files select * from core.driver_application_files",
      "update core.driver_application_files set kind = 'cin'",
      "delete from core.driver_application_files",
      "select core.expire_driver_applications(1)",
      "select core.driver_application_ref(1)",
    ];
    const reads = [
      "select * from core.driver_application_rows(null, null, null, null, 10)",
      `select * from core.driver_application_documents('${id}')`,
      `select * from core.driver_application_file('${id}', 'cin')`,
    ];
    const writes = [
      `select core.accept_driver_application('${id}', null, now())`,
      `select core.refuse_driver_application('${id}', 'x', now())`,
    ];
    const as = async (userId: string | null, claimed: string) => {
      await c.query("rollback");
      await c.query("begin");
      await c.query(
        "select set_config('app.user_id', $1, true), set_config('app.role', $2, true)",
        [userId ?? "", claimed],
      );
    };
    const check = async (userId: string | null, claimed: string, stored: string | null) => {
      const attempt = async (text: string, allowed: boolean) => {
        await as(userId, claimed);
        if (!allowed)
          await expect(c.query(text), `${stored} ${text}`).rejects.toMatchObject({ code: "42501" });
      };
      for (const text of tables) await attempt(text, false);
      for (const text of reads) {
        const allowed = stored !== null && READERS.includes(stored);
        await attempt(text, allowed);
        // The check can fail: an allowed role gets an answer from the same statement.
        if (allowed) await c.query(text);
      }
      for (const text of writes) await attempt(text, stored !== null && DECIDERS.includes(stored));
    };
    await check(null, "", null);
    await check(null, "admin", null);
    for (const role of ROLES) {
      const who = await account(role);
      await check(who.id, role, role);
      if (!DECIDERS.includes(role)) await check(who.id, "admin", role);
    }
    await c.query("rollback");
    await c.end();
    expect(await status(id)).toBe("received");
  });
});

describe("the files", () => {
  it("SEC10 FE-05: a PDF is stored as a copy that holds its pages only, with the size and the hash of the copy", async () => {
    const token = await startToken();
    const before = new Set(files.objects.keys());
    const bytes = pdfOf(20_000, { catalog: "/OpenAction<</S/JavaScript/JS(1)>>", text: "Permis" });
    const copy = vi.spyOn(PdfCopies.prototype, "copy");
    onTestFinished(() => copy.mockRestore());
    const r = await upload(token, "licence", [{ bytes }], "10.9.8.7");
    // The line counts the places of the sender's address.
    expect(copy.mock.calls.map(([, sender]) => sender?.ip)).toEqual(["10.9.8.7"]);
    expect(r.statusCode, r.body).toBe(201);
    const [key] = [...files.objects.keys()].filter((k) => !before.has(k));
    const stored = await files.get(key!);
    expect(stored.equals(await copyOf(bytes))).toBe(true);
    const doc = await PDFDocument.load(stored);
    expect(doc.catalog.keys().map(String).sort()).toEqual(["/Pages", "/Type"]);
    expect([doc.getPageCount(), doc.getPage(0).getSize()]).toEqual([
      1,
      { width: 200, height: 100 },
    ]);
    expect(r.json().size_bytes).toBe(stored.length);
    expect(
      await one("select size_bytes::int as size, sha256 from core.files where storage_key = $1", [
        key,
      ]),
    ).toEqual({ size: stored.length, sha256: createHash("sha256").update(stored).digest("hex") });
  });

  it("SEC10 FE-05: a PDF that cannot be rebuilt is 400 pdfRefused, nothing stored", async () => {
    const token = await startToken();
    const before = files.objects.size;
    const broken = { bytes: fileOf(SAMPLES["application/pdf"], 3_000) };
    expect(errorOf(await upload(token, "licence", [broken]))).toEqual([
      400,
      "VALIDATION_FAILED",
      field("file", "pdfRefused"),
    ]);
    expect(files.objects.size).toBe(before);
  });

  it.each(DRIVER_APPLICATION_KINDS)(
    "FE-05: %s: every refusal of a file leaves nothing stored; a replacement queues the old object",
    async (kind) => {
      const token = await startToken();
      const before = files.objects.size;
      const rows = () => count("core.driver_application_files");
      const rowsBefore = await rows();
      const bad = (reason: string) => [400, "VALIDATION_FAILED", field("file", reason)];
      const html = { bytes: Buffer.from("<html><script></script></html>"), filename: "x.png" };
      expect(errorOf(await upload(token, kind, []))).toEqual(bad("required"));
      expect(errorOf(await upload(token, kind, [html]))).toEqual(bad("badType"));
      expect(errorOf(await upload(token, kind, [png(MAX_ATTACHMENT_BYTES + 1)]))).toEqual(
        bad("tooLarge"),
      );
      expect(errorOf(await upload(token, kind, [png(), png()]))).toEqual(bad("tooMany"));
      const virus = { bytes: Buffer.concat([SAMPLES["application/pdf"], Buffer.from(EICAR)]) };
      expect(errorOf(await upload(token, kind, [virus]))).toEqual([
        422,
        "RULE_REFUSED",
        field("file", "infected"),
      ]);
      scanner.down = true;
      expect(errorOf(await upload(token, kind))).toEqual([
        503,
        "PROVIDER_UNAVAILABLE",
        field("file", "scanUnavailable"),
      ]);
      scanner.down = false;
      files.down = true;
      expect(errorOf(await upload(token, kind))).toEqual([
        503,
        "PROVIDER_UNAVAILABLE",
        field("file", "storeUnavailable"),
      ]);
      files.down = false;
      await q(
        "create function public.boom() returns trigger language plpgsql as $$ begin raise exception 'boom'; end $$",
      );
      await q(
        "create trigger boom before insert on core.driver_application_files for each row execute function public.boom()",
      );
      expect((await upload(token, kind)).statusCode).toBe(500);
      await q("drop trigger boom on core.driver_application_files");
      await q("drop function public.boom()");
      expect([files.objects.size, await rows()]).toEqual([before, rowsBefore]);

      expect((await upload(token, kind, [png(MAX_ATTACHMENT_BYTES)])).statusCode).toBe(201);
      const old = [...files.objects.keys()].at(-1)!;
      const erasures = await queued();
      expect((await upload(token, kind, [pdf()])).statusCode).toBe(201);
      expect(await queued()).toBe(erasures + 1);
      expect(await rows()).toBe(rowsBefore + 1);
      expect(await count("core.files where storage_key = $1", [old])).toBe(0);
      await runProofFileErasure(workerDb, files);
      expect(files.objects.has(old)).toBe(false);
      expect(files.objects.size).toBe(before + 1);
    },
  );

  it("FE-05 GH-438: the file stays when the COMMIT answer of its row is lost, though the route has no key", async () => {
    const token = await startToken();
    const before = [...files.objects.keys()];
    loseCommitAnswer("core.add_driver_application_file", 1);
    try {
      expect((await upload(token, "cin")).statusCode).toBe(500);
    } finally {
      vi.restoreAllMocks();
    }
    const kept = [...files.objects.keys()].filter((k) => !before.includes(k));
    expect(kept).toHaveLength(1);
    const linked =
      "core.driver_application_files d join core.files f on f.id = d.file_id where f.storage_key = $1";
    expect(await count(linked, kept)).toBe(1);
  });

  it("FE-05: 30 stored files for one application, replaced ones included", async () => {
    const token = await startToken();
    for (let i = 0; i < PROVISIONAL.driverApplicationMaxStoredUploads; i += 1)
      expect((await upload(token, "cin")).statusCode, `upload ${i}`).toBe(201);
    const before = files.objects.size;
    expect(errorOf(await upload(token, "licence"))).toEqual([
      422,
      "RULE_REFUSED",
      field("file", "tooManyUploads"),
    ]);
    expect(files.objects.size).toBe(before);
  });
});

// SEC8: one file per paper, 30 MB in all for the files an application holds now.
describe("SEC8 what one application may store", () => {
  const FULL = 5 * 1024 * 1024;
  const KINDS = DRIVER_APPLICATION_KINDS;
  const row = (token: string) =>
    one(
      `select a.stored_uploads, count(f.file_id)::int as files, coalesce(sum(x.size_bytes), 0)::int as bytes
         from core.driver_applications a
         left join core.driver_application_files f on f.application_id = a.id
         left join core.files x on x.id = f.file_id
        where a.token_hash = $1 group by a.id`,
      [createHash("sha256").update(token).digest("hex")],
    );

  it("SEC8 FE-05: a paper sent again replaces the file of its kind: one file each, and the old one waits for the erasing pass", async () => {
    const token = await startToken();
    const waiting = await queued();
    for (const [kind, size] of [
      ["cin", 2_000],
      ["cin", 2_500],
      ["licence", 3_000],
    ] as const)
      expect((await upload(token, kind, [png(size)])).statusCode).toBe(201);
    expect(await row(token)).toEqual({ stored_uploads: 3, files: 2, bytes: 5_500 });
    expect(await queued()).toBe(waiting + 1);
  });

  it("SEC8 FE-05: six papers of 5 MB fit, each one can be replaced, and the application is sent", async () => {
    const token = await startToken();
    for (const kind of [...KINDS, ...KINDS])
      expect((await upload(token, kind, [png(FULL)])).statusCode, kind).toBe(201);
    expect(PROVISIONAL.driverApplicationMaxStoredBytes).toBe(30 * 1024 * 1024);
    expect(await row(token)).toEqual({ stored_uploads: 12, files: 6, bytes: 30 * 1024 * 1024 });
    expect((await send(token, { phone: phone() })).statusCode).toBe(201);
  });

  it("SEC8 FE-05: a file over the total is refused before the scan and stores nothing; the one it replaces does not count", async () => {
    const token = await startToken();
    for (const kind of ["cin", "licence"]) expect((await upload(token, kind)).statusCode).toBe(201);
    // Six papers of 5 MB are the total itself, so the stored size of one is made bigger here, without the check of one file.
    await q("alter table core.files drop constraint files_size_bytes_check");
    onTestFinished(async () => {
      await q("update core.files set size_bytes = 5242880 where size_bytes > 5242880");
      await q(
        "alter table core.files add constraint files_size_bytes_check check (size_bytes between 1 and 5242880)",
      );
    });
    await q(
      `update core.files set size_bytes = $2 where id =
         (select f.file_id from core.driver_application_files f join core.driver_applications a on a.id = f.application_id
           where a.token_hash = $1 and f.kind = 'cin')`,
      [
        createHash("sha256").update(token).digest("hex"),
        PROVISIONAL.driverApplicationMaxStoredBytes - 4_000,
      ],
    );
    const before = files.objects.size;
    const scan = vi.spyOn(scanner, "scan");
    try {
      expect(errorOf(await upload(token, "licence", [png(4_001)]))).toEqual([
        422,
        "RULE_REFUSED",
        field("file", "tooManyUploads"),
      ]);
      expect(scan).not.toHaveBeenCalled();
    } finally {
      scan.mockRestore();
    }
    expect(files.objects.size).toBe(before);
    // Exactly the total, with the first licence gone.
    expect((await upload(token, "licence", [png(4_000)])).statusCode).toBe(201);
    // A lighter file in place of the heavy one makes room again.
    expect((await upload(token, "cin", [png(FULL)])).statusCode).toBe(201);
    expect((await upload(token, "insurance", [png(FULL)])).statusCode).toBe(201);
  });
});

// #502: the last upload RECEIVED wins, however long the scan of an earlier one takes.
describe("#502: two uploads of one kind", () => {
  /** Holds the scan of exactly these bytes until `release()`; `reached` resolves when the scan has begun. */
  function holdScanOf(bytes: Buffer) {
    let release!: () => void;
    let begun!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const reached = new Promise<void>((r) => (begun = r));
    const real = scanner.scan.bind(scanner);
    const spy = vi.spyOn(scanner, "scan").mockImplementation(async (b) => {
      if (b.equals(bytes)) {
        begun();
        await gate;
      }
      return real(b);
    });
    return { reached, release, restore: () => spy.mockRestore() };
  }
  const others = DRIVER_APPLICATION_KINDS.filter((k) => k !== "cin");
  const newKeys = (before: string[]) =>
    [...files.objects.keys()].filter((k) => !before.includes(k));
  async function cinOfSent(token: string) {
    const r = await send(token, { phone: phone() });
    expect(r.statusCode, r.body).toBe(201);
    const seen = await doc(await account("logistics"), await idOf(r.json().reference), "cin");
    expect(seen.statusCode, seen.body).toBe(200);
    return seen.rawPayload;
  }

  it("FE-05 #502: the one received later is kept when the earlier one is stored after it; both answer 201", async () => {
    const token = await filled(others);
    const a = png(2_100);
    const b = pdf(3_100);
    const before = [...files.objects.keys()];
    const erasures = await queued();
    const held = holdScanOf(a.bytes);
    try {
      const first = upload(token, "cin", [a]);
      await held.reached;
      const second = await upload(token, "cin", [b]);
      expect(second.statusCode, second.body).toBe(201);
      const keyB = newKeys(before)[0]!;
      held.release();
      const late = await first;
      expect([late.statusCode, late.json()]).toEqual([
        201,
        { kind: "cin", content_type: "image/png", size_bytes: a.bytes.length },
      ]);
      const keyA = newKeys(before).find((k) => k !== keyB)!;
      expect(await count("core.files where storage_key = $1", [keyA])).toBe(0);
      expect(
        await count("core.outbox where topic = 'file.erase' and payload->>'storage_key' = $1", [
          keyA,
        ]),
      ).toBe(1);
      expect(await queued()).toBe(erasures + 1);
      expect((await cinOfSent(token)).equals(await copyOf(b.bytes))).toBe(true);
      // Both count in the 30 stored files of an application.
      expect(
        (
          await one("select stored_uploads from core.driver_applications where token_hash = $1", [
            createHash("sha256").update(token).digest("hex"),
          ])
        ).stored_uploads,
      ).toBe(others.length + 2);
    } finally {
      held.release();
      held.restore();
    }
  });

  it("FE-05 #502: a later upload that is refused keeps the earlier one, stored after the refusal", async () => {
    const token = await filled(others);
    const a = png(2_200);
    const virus = { bytes: Buffer.concat([SAMPLES["application/pdf"], Buffer.from(EICAR)]) };
    const held = holdScanOf(a.bytes);
    try {
      const first = upload(token, "cin", [a]);
      await held.reached;
      expect(errorOf(await upload(token, "cin", [virus]))).toEqual([
        422,
        "RULE_REFUSED",
        field("file", "infected"),
      ]);
      held.release();
      expect((await first).statusCode).toBe(201);
      expect((await cinOfSent(token)).equals(a.bytes)).toBe(true);
    } finally {
      held.release();
      held.restore();
    }
  });

  it("FE-05 #502: an upload of another kind received later changes nothing for the one in the scan", async () => {
    const token = await filled(others.filter((k) => k !== "licence"));
    const a = png(2_300);
    const erasures = await queued();
    const held = holdScanOf(a.bytes);
    try {
      const first = upload(token, "cin", [a]);
      await held.reached;
      expect((await upload(token, "licence", [pdf()])).statusCode).toBe(201);
      held.release();
      expect((await first).statusCode).toBe(201);
      expect(await queued()).toBe(erasures);
      expect((await cinOfSent(token)).equals(a.bytes)).toBe(true);
    } finally {
      held.release();
      held.restore();
    }
  });
});

const usageOf = async (area: string) =>
  Number(
    (await one("select o_bytes from core.public_upload_usage($1) where o_area = $2", [
      new Date(clock.now).toISOString(),
      area,
    ]))!.o_bytes,
  );

describe("#497: the ceiling of what the applications nobody decided may hold", () => {
  it("BO-11 #497: one byte over is 503 `storageFull` before the scan, nothing stored; exactly at it passes; the other areas stay open", async () => {
    const token = await startToken();
    const part = png(2_000);
    const used = await usageOf("driverApplications");
    ceilings.driverApplications = used + part.bytes.length - 1;
    const before = [scanner.scanned.length, files.objects.size, await count("core.files")];
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    expect(errorOf(await upload(token, "cin", [part]))).toEqual([
      503,
      "PROVIDER_UNAVAILABLE",
      field("file", "storageFull"),
    ]);
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([
      JSON.stringify({
        event: "public_upload_ceiling_reached",
        area: "driverApplications",
        bytes: used,
        ceiling: used + part.bytes.length - 1,
      }),
    ]);
    warn.mockRestore();
    expect([scanner.scanned.length, files.objects.size, await count("core.files")]).toEqual(before);
    // The token is checked first: a dead one keeps its own answer.
    expect((await upload("z".repeat(43), "cin", [part])).statusCode).toBe(422);
    ceilings.driverApplications = used + part.bytes.length;
    ceilings.claimUploads = 0;
    ceilings.contact = 0;
    expect((await upload(token, "cin", [part])).statusCode).toBe(201);
    expect(await usageOf("driverApplications")).toBe(used + part.bytes.length);
  });

  it("BO-11 #497: a replaced file counts until its object is erased: sending one kind again and again reaches the ceiling", async () => {
    const token = await startToken();
    const part = png(2_000);
    const used = await usageOf("driverApplications");
    ceilings.driverApplications = used + 3 * part.bytes.length;
    const codes: number[] = [];
    for (let i = 0; i < 4; i += 1) codes.push((await upload(token, "cin", [part])).statusCode);
    expect(codes).toEqual([201, 201, 201, 503]);
    expect(await usageOf("driverApplications")).toBe(used + 3 * part.bytes.length);
    // The worker's pass deletes the two replaced objects: their room is free again.
    await runProofFileErasure(workerDb, files);
    expect((await upload(token, "cin", [part])).statusCode).toBe(201);
  });

  it("BO-11 #497: a draft and a sent application count; a decided one no longer does", async () => {
    const used = await usageOf("driverApplications");
    const { id } = await sent();
    const held = Number(
      (await one(
        "select sum(x.size_bytes) as n from core.driver_application_files f join core.files x on x.id = f.file_id where f.application_id = $1",
        [id],
      ))!.n,
    );
    expect(held).toBeGreaterThan(0);
    expect(await usageOf("driverApplications")).toBe(used + held);
    expect((await refuse(await account("logistics"), id)).statusCode).toBe(200);
    expect(await usageOf("driverApplications")).toBe(used);
  });
});

describe("captcha, limits and expiry", () => {
  it("FE-05: a wrong or reused captcha answer is refused", async () => {
    const refused = [422, "RULE_REFUSED", field("captcha", "failed")];
    expect(errorOf(await start(undefined, "wrong"))).toEqual(refused);
    const once = answer();
    expect((await start(undefined, once)).statusCode).toBe(201);
    expect(errorOf(await start(undefined, once))).toEqual(refused);
  });

  it("SEC8 FE-05: 10 starts in 24 hours and 30 sends an hour per IP, and a limited start does not spend the captcha", async () => {
    const ip = "10.3.0.1";
    for (let i = 0; i < PROVISIONAL.driverApplicationStartsPerIp.limit; i += 1)
      expect((await start(ip)).statusCode).toBe(201);
    expect(PROVISIONAL.driverApplicationStartsPerIp).toEqual({ limit: 10, windowMs: 86_400_000 });
    const kept = answer();
    const over = await start(ip, kept);
    expect(over.statusCode).toBe(429);
    expect(Number(over.headers["retry-after"])).toBeGreaterThan(0);
    expect((await start("10.3.0.2", kept)).statusCode).toBe(201);
    const sendIp = "10.3.0.3";
    for (let i = 0; i < PROVISIONAL.driverApplicationSendsPerIp.limit; i += 1)
      expect((await send("unknown-token", {}, sendIp)).statusCode).toBe(422);
    expect((await send("unknown-token", {}, sendIp)).statusCode).toBe(429);
  });

  it("SEC8 FE-05: the token ends 2 hours after the start, for a document and for the sending", async () => {
    const token = await filled();
    const started = clock.now;
    expect(UPLOAD_TOKEN_MS).toBe(2 * 60 * 60_000);
    clock.now = started + UPLOAD_TOKEN_MS - 60_000;
    expect((await upload(token, "cin")).statusCode).toBe(201);
    clock.now = started + UPLOAD_TOKEN_MS;
    const gone = [422, "RULE_REFUSED", field("upload_token", "expired")];
    expect(errorOf(await upload(token, "cin"))).toEqual(gone);
    expect(errorOf(await send(token))).toEqual(gone);
    expect(errorOf(await upload("no-such-token", "cin"))).toEqual(gone);
    expect(errorOf(await send("no-such-token"))).toEqual(gone);
  });

  it("SEC8 FE-05: a name is stored clean, and one with nothing left is refused", async () => {
    const token = await filled();
    expect((await send(token, { full_name: "\u202e\u200f" })).statusCode).toBe(400);
    const r = await send(token, {
      full_name: `\u202eأَمَل Té${"\u0301".repeat(20)}st`,
      phone: phone(),
    });
    expect(r.statusCode, r.body).toBe(201);
    const { full_name } = await one(
      "select full_name from core.driver_applications where reference = $1",
      [r.json().reference],
    );
    expect(full_name).toBe(`أَمَل Té${"\u0301".repeat(8)}st`);
  });

  it("FE-05: a blank or NUL name is refused before anything", async () => {
    const token = await filled();
    for (const [full_name, reason] of [
      ["   ", "required"],
      ["A\u0000B", "invalid"],
    ] as const)
      expect(errorOf(await send(token, { full_name }))).toEqual([
        400,
        "VALIDATION_FAILED",
        field("full_name", reason),
      ]);
    expect((await send(token, { vehicle: "camion" })).statusCode).toBe(400);
    expect((await send(token, { phone: "+33612345678" })).statusCode).toBe(400);
  });
});

describe("decisions", () => {
  it("BO-11 DR19: a second decision is 409; two acceptances at once make one driver", async () => {
    const staff = await account("admin");
    const a = await sent();
    expect((await refuse(staff, a.id, "  Permis périmé  ")).json()).toMatchObject({
      status: "refused",
      refusal_reason: "Permis périmé",
      driver_id: null,
    });
    const decided = [409, "STATE_CONFLICT", field("status", "alreadyDecided")];
    expect(errorOf(await refuse(staff, a.id))).toEqual(decided);
    expect(errorOf(await accept(staff, a.id))).toEqual(decided);
    const item = (await get(staff, a.id)).json();
    expect(Date.parse(item.erase_at) - Date.parse(item.decided_at)).toBe(30 * 24 * HOUR);

    const b = await sent();
    const drivers = () => count("core.accounts where role = 'driver'");
    const before = await drivers();
    const both = await Promise.all([accept(staff, b.id), accept(await account("logistics"), b.id)]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(await drivers()).toBe(before + 1);
    expect(errorOf(await refuse(staff, b.id))).toEqual(decided);
    expect((await accept(staff, randomUUID())).statusCode).toBe(404);
    expect((await refuse(staff, randomUUID())).statusCode).toBe(404);
  });

  it("BO-11 DR19: a taken phone leaves it received and writes nothing; another phone is accepted", async () => {
    const staff = await account("logistics");
    const taken = phone();
    await q(
      "insert into core.accounts (kind, role, full_name, phone_e164) values ('customer', 'individual', 'Cliente Test', $1)",
      [taken],
    );
    const a = await sent({ phone: taken });
    const snapshot = async () =>
      JSON.stringify([
        await count("core.accounts"),
        await count("gestion.audit_events"),
        await one(
          "select status, decided_at, driver_id from core.driver_applications where id = $1",
          [a.id],
        ),
      ]);
    const before = await snapshot();
    expect(errorOf(await accept(staff, a.id))).toEqual([
      422,
      "RULE_REFUSED",
      field("phone", "phoneTaken"),
    ]);
    expect(await snapshot()).toBe(before);
    const other = phone();
    const done = await accept(staff, a.id, { phone: other });
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json().phone).toBe(taken);
    expect(
      (await one("select phone_e164 from core.accounts where id = $1", [done.json().driver_id]))
        .phone_e164,
    ).toBe(other);
  });

  it("BO-11: an acceptance counts in the same hourly counter as createDriver", async () => {
    const staff = await account("admin");
    const a = await sent();
    const { limit } = PROVISIONAL.driverStaffWrites;
    await redis.del(`rl:driver-staff:${staff.id}`);
    for (let i = 0; i < limit; i += 1)
      await call("POST", "/v1/drivers", { who: staff, body: { name: "Livreur", phone: phone() } });
    expect((await accept(staff, a.id)).statusCode).toBe(429);
    expect(await status(a.id)).toBe("received");
    await redis.del(`rl:driver-staff:${staff.id}`);
  });

  it("BO-11 DR19: a refusal needs a reason of 1 to 500 characters without NUL", async () => {
    const staff = await account("admin");
    const a = await sent();
    for (const reason of ["", "   ", "a\u0000b", "x".repeat(501)])
      expect((await refuse(staff, a.id, reason)).statusCode, JSON.stringify(reason)).toBe(400);
    expect(await status(a.id)).toBe("received");
    expect((await refuse(staff, a.id, "x".repeat(500))).statusCode).toBe(200);
  });

  it("FE-05: the same phone twice keeps both, counted for staff only, with identical public answers", async () => {
    const staff = await account("management");
    const number = phone();
    const a = await sent({ phone: number });
    const token = await filled();
    const second = await send(token, { phone: number });
    expect(Object.keys(second.json()).sort()).toEqual(["received_at", "reference"]);
    expect(second.statusCode).toBe(201);
    for (const id of [a.id, await idOf(second.json().reference)])
      expect((await get(staff, id)).json().same_phone_count).toBe(1);
  });
});

// Each test holds one transaction open and runs the other call on a second connection: without `for update` in the definer, both fail.
describe("two connections on one application", () => {
  async function appConnection(who?: { id: string; role: string }) {
    const c = new pg.Client({ connectionString: testDb.url("fastgo_app") });
    await c.connect();
    await c.query("begin");
    await c.query("select set_config('app.user_id', $1, true), set_config('app.role', $2, true)", [
      who?.id ?? "",
      who?.role ?? "",
    ]);
    const pid = (await c.query("select pg_backend_pid() as pid")).rows[0].pid as number;
    return { c, pid };
  }
  async function waitsOnLock(pid: number) {
    for (let i = 0; i < 400; i += 1) {
      const r = await q("select wait_event_type from pg_stat_activity where pid = $1", [pid]);
      if (r.rows[0]?.wait_event_type === "Lock") return;
      await new Promise((res) => setTimeout(res, 25));
    }
    throw new Error(`backend ${pid} never waited on a lock`);
  }

  it("BO-11 DR19: an acceptance that waits for an uncommitted one is refused, and one driver exists", async () => {
    const a = await sent();
    const drivers = () => count("core.accounts where role = 'driver'");
    const before = await drivers();
    const first = await appConnection({ id: (await account("admin")).id, role: "admin" });
    const second = await appConnection({ id: (await account("logistics")).id, role: "logistics" });
    try {
      const acceptWith = "select core.accept_driver_application($1, $2, now())";
      await first.c.query(acceptWith, [a.id, phone()]);
      const late = second.c.query(acceptWith, [a.id, phone()]).then(
        () => "accepted",
        (e: { code?: string; hint?: string }) => `${e.code} ${e.hint}`,
      );
      await waitsOnLock(second.pid);
      await first.c.query("commit");
      expect(await late).toBe("55000 alreadyDecided");
      await second.c.query("commit");
      expect(await drivers()).toBe(before + 1);
    } finally {
      await first.c.end();
      await second.c.end();
    }
  });

  it("BO-11 DR19: a refusal that waits for an uncommitted acceptance is refused, and the acceptance stays", async () => {
    const a = await sent();
    const first = await appConnection({ id: (await account("admin")).id, role: "admin" });
    const second = await appConnection({ id: (await account("logistics")).id, role: "logistics" });
    try {
      await first.c.query("select core.accept_driver_application($1, null, now())", [a.id]);
      const late = second.c
        .query("select core.refuse_driver_application($1, 'Motif test', now())", [a.id])
        .then(
          () => "refused",
          (e: { code?: string; hint?: string }) => `${e.code} ${e.hint}`,
        );
      await waitsOnLock(second.pid);
      await first.c.query("commit");
      expect(await late).toBe("55000 alreadyDecided");
      expect(await status(a.id)).toBe("accepted");
    } finally {
      await first.c.end();
      await second.c.end();
    }
  });

  it("FE-05: the same token sent twice at once makes one application, with one reference", async () => {
    const token = await filled();
    const hash = createHash("sha256").update(token).digest("hex");
    const at = new Date(clock.now).toISOString();
    const sendSql =
      "select o_outcome, o_reference from core.submit_driver_application($1, 'Walid Candidat', $2, 'moto', $3)";
    const number = phone();
    const first = await appConnection();
    const second = await appConnection();
    try {
      const won = (await first.c.query(sendSql, [hash, number, at])).rows[0];
      const late = second.c.query(sendSql, [hash, number, at]);
      await waitsOnLock(second.pid);
      await first.c.query("commit");
      expect((await late).rows[0]).toEqual({ o_outcome: "sent", o_reference: won.o_reference });
      await second.c.query("commit");
    } finally {
      await first.c.end();
      await second.c.end();
    }
  });

  it("FE-05: a document that waits for an uncommitted sending answers expired and stores nothing", async () => {
    const token = await filled();
    const hash = createHash("sha256").update(token).digest("hex");
    const at = new Date(clock.now).toISOString();
    const key = `driverapp/${randomUUID()}`;
    const first = await appConnection();
    const second = await appConnection();
    try {
      await first.c.query(
        "select core.submit_driver_application($1, 'Walid Candidat', $2, 'moto', $3)",
        [hash, phone(), at],
      );
      const late = second.c.query(
        `select o_outcome as outcome from core.add_driver_application_file($1, 'cin', $2, 'image/png', 2000, repeat('a', 64), $3, 1)`,
        [hash, key, at],
      );
      await waitsOnLock(second.pid);
      await first.c.query("commit");
      expect((await late).rows[0].outcome).toBe("expired");
      await second.c.query("commit");
      expect(await count("core.files where storage_key = $1", [key])).toBe(0);
    } finally {
      await first.c.end();
      await second.c.end();
    }
  });
});

// The policies of 0121, tried as the two definer owners (superuser `set role`); everything is rolled back.
describe("the definer roles can do no more than the policies say", () => {
  async function asRole<T>(role: string, work: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = testDb.superClient;
    await c.query("begin");
    try {
      await c.query(`set local role ${role}`);
      return await work(c);
    } finally {
      await c.query("rollback");
    }
  }
  const present = (key: string) => count("core.files where storage_key = $1", [key]);

  it("BO-11: the driver writer deletes neither a claim file nor a linked application file", async () => {
    const claim = `claim/${randomUUID()}`;
    await q(
      `insert into core.files (id, storage_key, mime_type, size_bytes, sha256, scanned_at, created_at)
         values (gen_random_uuid(), $1, 'image/png', 1, repeat('a', 64), now(), now())`,
      [claim],
    );
    const { id } = await sent();
    const linked = (
      await one(
        "select x.storage_key as k from core.driver_application_files f join core.files x on x.id = f.file_id where f.application_id = $1 and f.kind = 'cin'",
        [id],
      )
    ).k as string;
    await asRole("fastgo_driver_writer", async (c) => {
      for (const key of [claim, linked])
        expect(
          (await c.query("delete from core.files where storage_key = $1", [key])).rowCount,
          key,
        ).toBe(0);
      // With no WHERE, only the delete policy decides (no read policy hides a row first).
      await c.query("delete from core.files");
      await c.query("reset role");
      expect([await present(claim), await present(linked)]).toEqual([1, 1]);
    });
    await q("delete from core.files where storage_key = $1", [claim]);
  });

  it("BO-11: the driver writer queues a file erasure and no other outbox topic", async () => {
    const insert = "insert into core.outbox (topic, payload) values ($1, '{}'::jsonb)";
    await asRole("fastgo_driver_writer", async (c) => {
      expect((await c.query(insert, ["file.erase"])).rowCount).toBe(1);
      await expect(c.query(insert, ["order.confirmed"])).rejects.toMatchObject({ code: "42501" });
    });
  });

  it("BO-11: the eraser writes its own audit line with no actor, and no other", async () => {
    const actor = (await account("admin")).id;
    const insert = `insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
      values ($1, null, $2, 'driverApplication', 'x', '{}'::jsonb)`;
    const own = "driverApplication.erased";
    await asRole("fastgo_account_eraser", async (c) => {
      expect((await c.query(insert, [null, own])).rowCount).toBe(1);
    });
    for (const values of [
      [null, "driverApplication.accepted"],
      [actor, own],
    ])
      await asRole("fastgo_account_eraser", async (c) => {
        await expect(c.query(insert, values), String(values)).rejects.toMatchObject({
          code: "42501",
        });
      });
  });

  it("BO-11: the eraser locks an application and cannot change it", async () => {
    const { id } = await sent();
    await asRole("fastgo_account_eraser", async (c) => {
      const locked = await c.query(
        "select id from core.driver_applications where id = $1 for update",
        [id],
      );
      expect(locked.rowCount).toBe(1);
      await expect(
        c.query("update core.driver_applications set stored_uploads = 0 where id = $1", [id]),
      ).rejects.toMatchObject({ code: "42501" });
    });
  });
});

describe("erasure and privacy", () => {
  const age = (id: string, column: string, interval: string) =>
    q(`update core.driver_applications set ${column} = now() - $2::interval where id = $1`, [
      id,
      interval,
    ]);
  const exists = async (id: string) =>
    (await count("core.driver_applications where id = $1", [id])) === 1;
  const keysOf = async (id: string) =>
    (
      await q(
        "select x.storage_key from core.driver_application_files f join core.files x on x.id = f.file_id where f.application_id = $1",
        [id],
      )
    ).rows.map((r) => r.storage_key as string);
  const draftOf = async (token: string) =>
    (
      await one("select id from core.driver_applications where token_hash = $1", [
        createHash("sha256").update(token).digest("hex"),
      ])
    ).id as string;

  it("BO-11: each status is erased just after its limit and not before; accepted is kept; no personal value is left", async () => {
    await q("delete from core.driver_application_files");
    // the vehicles of the applications accepted above (0142) keep the reference; only accepted ones have a vehicle, and they are never erased
    await q("update core.vehicles set application_id = null");
    await q("delete from core.driver_applications");
    const staff = await account("admin");
    const name = "Zyxwv Effacable";
    const numbers = [phone(), phone(), phone(), phone()];
    const draft = await draftOf(await filled(["cin"]));
    const refused = await sent({ full_name: name, phone: numbers[0] });
    expect((await refuse(staff, refused.id, `Refus de ${name}`)).statusCode).toBe(200);
    const received = await sent({ full_name: name, phone: numbers[1] });
    const neighbour = await sent({ full_name: "Voisin Test", phone: numbers[2] });
    const accepted = await sent({ full_name: "Accepte Test", phone: numbers[3] });
    expect((await accept(staff, accepted.id)).statusCode).toBe(200);

    const cases = [
      [draft, "started_at", "1 hour 59 minutes", "2 hours 1 minute"],
      [refused.id, "decided_at", "29 days 23 hours", "30 days 1 hour"],
      [received.id, "submitted_at", "89 days 23 hours", "90 days 1 hour"],
    ] as const;
    await age(accepted.id, "submitted_at", "900 days");
    await age(accepted.id, "started_at", "900 days");
    await age(accepted.id, "decided_at", "900 days");
    for (const [id, column, early] of cases) await age(id, column, early);
    await runProofFileErasure(workerDb, files);
    for (const [id] of cases) expect(await exists(id), id).toBe(true);

    const erased: string[] = [];
    for (const [id, column, , late] of cases) {
      const keys = await keysOf(id);
      expect(keys.length).toBeGreaterThan(0);
      await age(id, column, late);
      await runProofFileErasure(workerDb, files);
      expect(await exists(id), column).toBe(false);
      for (const key of keys) expect(files.objects.has(key)).toBe(false);
      erased.push(...keys);
    }
    expect(await count("core.files where storage_key = any($1::text[])", [erased])).toBe(0);
    expect(await exists(neighbour.id)).toBe(true);
    expect((await keysOf(neighbour.id)).every((k) => files.objects.has(k))).toBe(true);
    expect((await keysOf(neighbour.id)).length).toBe(6);
    expect(await exists(accepted.id)).toBe(true);

    const lines = (
      await q(
        "select entity_id, actor_id, details from gestion.audit_events where action = 'driverApplication.erased' order by at",
      )
    ).rows;
    expect(lines.map((l) => [l.entity_id, l.actor_id, l.details])).toEqual([
      [refused.id, null, { reference: refused.reference, status: "refused" }],
      [received.id, null, { reference: received.reference, status: "received" }],
    ]);

    // RV-18: every text and jsonb column of core and gestion.
    const columns = (
      await q(
        `select table_schema as s, table_name as t, column_name as c from information_schema.columns
          where table_schema in ('core', 'gestion') and data_type in ('text', 'jsonb', 'character varying', 'ARRAY')`,
      )
    ).rows;
    expect(columns.length).toBeGreaterThan(50);
    const found = async (value: string) => {
      const out: string[] = [];
      for (const { s, t, c } of columns)
        if (await count(`${s}."${t}" where "${c}"::text like $1`, [`%${value}%`]))
          out.push(`${s}.${t}.${c}`);
      return out;
    };
    for (const value of [name, numbers[0]!, numbers[1]!]) expect(await found(value)).toEqual([]);
    // The scan sees what is there (RV-12).
    expect(await found("Voisin Test")).toContain("core.driver_applications.full_name");
  }, 120_000);

  it("SEC8 BO-11: the frequent pass erases a draft of 2 hours with its files and the replaced ones, and nothing sent", async () => {
    const token = await filled(["cin", "licence"]);
    const id = await draftOf(token);
    const [replaced] = await keysOf(id);
    const kept = await sent();
    const keptKeys = await keysOf(kept.id);
    await upload(token, "cin", [png(2_400)]);
    await upload(token, "licence", [png(2_400)]);
    await runDriverApplicationErasure(workerDb, files);
    expect(await exists(id)).toBe(true);
    // A replaced file does not wait for the daily pass either.
    expect(files.objects.has(replaced!)).toBe(false);
    const keys = await keysOf(id);
    expect(keys.every((k) => files.objects.has(k))).toBe(true);
    await age(id, "started_at", "2 hours 1 minute");
    await runDriverApplicationErasure(workerDb, files);
    expect(await exists(id)).toBe(false);
    expect(keys.filter((k) => files.objects.has(k))).toEqual([]);
    expect(await exists(kept.id)).toBe(true);
    expect(keptKeys.every((k) => files.objects.has(k))).toBe(true);
  });

  it("BO-11: no name, phone, token, reason or IP reaches a log", async () => {
    const spies = (["log", "warn", "error", "debug", "verbose"] as const).map((level) =>
      vi.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(" "));
      }),
    );
    for (const stream of [process.stdout, process.stderr]) {
      const write = stream.write.bind(stream);
      spies.push(
        vi.spyOn(stream, "write").mockImplementation(((chunk: any, ...rest: any[]) => {
          logged.push(String(chunk));
          return (write as any)(chunk, ...rest);
        }) as any) as any,
      );
    }
    const staff = await account("admin");
    const number = phone();
    const token = await filled(["cin"]);
    files.down = true;
    await upload(token, "licence", [png()], "10.9.8.7");
    files.down = false;
    for (const kind of DRIVER_APPLICATION_KINDS.slice(1)) await upload(token, kind);
    const r = await send(token, { full_name: "Qwerty Journal", phone: number }, "10.9.8.7");
    const id = await idOf(r.json().reference);
    await doc(staff, id, "cin");
    await refuse(staff, id, "Motif très confidentiel");
    for (const spy of spies) spy.mockRestore();
    const all = logged.join("\n");
    expect(all).toContain("orphan object left after a failed application upload");
    for (const secret of [
      "Qwerty Journal",
      number,
      token,
      "confidentiel",
      "10.9.8.7",
      "Nom Secret",
    ])
      expect(all).not.toContain(secret);
  });
});

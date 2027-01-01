/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import addFormatsModule from "ajv-formats";
import { Ajv2020 } from "ajv/dist/2020.js";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { parse } from "yaml";
import { CLAIM_UPLOAD_KEEP_HOURS, CLAIM_UPLOADS_UNSENT_MAX } from "@fastgo/domain";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { claimsOptions } from "../claims/wiring.ts";
import { fileOf, multipartForm } from "../contact/multipart-form.ts";
import { Db } from "../db/index.ts";
import { MemoryFileStore } from "../files/file-store.ts";
import { PdfCopies } from "../files/pdf-copies.ts";
import { rebuildPdf } from "../files/pdf-rebuild.ts";
import { pdfOf, SAMPLES } from "../files/samples.ts";
import { EICAR, FakeScanner } from "../files/scan.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { bundledSpecPath } from "../http/spec.ts";
import { runProofFileErasure } from "../orders/proof-erasure.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { PROVISIONAL } from "../provisional.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// GH-413 (ESP-06, BO-12): the attachments of a claim, over HTTP on a real database, with an in-memory object store and a fake scanner.
// Fake names and phones.

const ORIGIN = "https://gofast.example";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MB5 = 5 * 1024 * 1024;
const STAFF_READERS = [
  "management",
  "operations",
  "agent",
  "logistics",
  "customer_service",
  "accountant",
  "admin",
] as const;
const HANDLERS = ["operations", "agent", "customer_service", "admin"] as const;

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let db: Db;
let workerDb: Db;
let app: NestFastifyApplication;
const files = new MemoryFileStore();
const scanner = new FakeScanner();
const clock = { now: Date.now() };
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
  const deps = { db, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 7) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(
    auth,
    claimsOptions({
      db,
      redis,
      now: () => new Date(clock.now),
      attachments: { files, scanner },
      uploadCeilings: ceilings as typeof PROVISIONAL.publicUploadCeilings,
    }),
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
beforeEach(() => {
  clock.now = Date.now() + HOUR;
  files.down = false;
  scanner.down = false;
  Object.assign(ceilings, PROVISIONAL.publicUploadCeilings);
});

type Res = {
  statusCode: number;
  json: () => any;
  rawPayload: Buffer;
  headers: Record<string, any>;
};
type Who = { id: string; cookie: string; company: string | null };
const auth = (who?: Who) => ({
  origin: ORIGIN,
  ...(who ? { cookie: `session=${who.cookie}` } : {}),
});
const call = (method: "GET" | "POST" | "PATCH", url: string, who?: Who, body?: object) =>
  app.inject({
    method,
    url,
    remoteAddress: "127.0.0.1",
    payload: body,
    headers: { ...auth(who), ...(method === "POST" ? { "idempotency-key": randomUUID() } : {}) },
  }) as unknown as Promise<Res>;
const errorOf = (r: Res) => [r.statusCode, r.json().error?.code, r.json().error?.fields];
const field = (name: string, reason: string) => [{ name, reason }];

type Part = { bytes: Buffer; filename?: string };
const upload = (who: Who | undefined, parts: Part[], key: string = randomUUID()) => {
  const form = multipartForm(
    {},
    parts.map((p) => ({
      filename: p.filename ?? "piece",
      type: "application/octet-stream",
      bytes: p.bytes,
    })),
  );
  return app.inject({
    method: "POST",
    url: "/v1/ticket-attachments",
    remoteAddress: "127.0.0.1",
    payload: form.payload,
    headers: { ...auth(who), ...form.headers, "idempotency-key": key },
  }) as unknown as Promise<Res>;
};
const pdf = (filename = "facture.pdf", size = 3_000): Part => ({
  bytes: pdfOf(size),
  filename,
});
const png = (filename = "photo.png", size = 2_000): Part => ({
  bytes: fileOf(SAMPLES["image/png"], size),
  filename,
});
const up = async (who: Who, part: Part = png()): Promise<string> => {
  const r = await upload(who, [part]);
  expect(r.statusCode, r.rawPayload.toString()).toBe(201);
  return r.json().id as string;
};

let seq = 0;
async function account(role: string, company?: string): Promise<Who> {
  seq += 1;
  const kind = role === "individual" ? "customer" : role === "merchant" ? "merchant" : "staff";
  const { id } = await one(
    "insert into core.accounts (kind, role, full_name, phone_e164) values ($1, $2, $3, $4) returning id",
    [kind, role, `Personne ${role} ${seq}`, `+2162071${String(1000 + seq)}`],
  );
  let companyId: string | null = company ?? null;
  if (role === "merchant") {
    companyId ??= (
      await one("insert into core.companies (legal_name) values ($1) returning id", [
        `Société ${seq}`,
      ])
    ).id as string;
    await q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
      [companyId, id],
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
  const cookie = await new SessionStore(redis).create(id as string, !customer, v as string, driver);
  return { id: id as string, cookie, company: companyId };
}

async function order(who: Who) {
  seq += 1;
  const code = `FG-A${String(seq).padStart(3, "0")}-0000`;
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
  await q(
    `insert into core.orders (tracking_number, owner_account_id, owner_company_id, created_by, service, payment_mode, freight_payer,
                              total_millimes, pickup_address_id, recipient_id, status)
     values ($1, $2, $3, $4, 'standard', 'cashPickup', 'sender', 5000, $5, $6, 'delivered')`,
    [code, ...owner, who.id, pickup, rec],
  );
  return code;
}

const spec = parse(readFileSync(bundledSpecPath(), "utf8")) as Json;
const ajv = new Ajv2020({ strict: false, validateSchema: false });
(addFormatsModule as unknown as (a: Ajv2020) => void)(ajv);
const matches = (path: string, method: string, res: Res) => {
  const { schema } = spec.paths[path][method].responses[res.statusCode].content["application/json"];
  const validate = ajv.compile({ ...schema, components: spec.components });
  expect(validate(res.json()) ? true : JSON.stringify(validate.errors)).toBe(true);
};

const open = (who: Who, code: string, ids?: string[]) =>
  call("POST", "/v1/tickets", who, {
    order_code: code,
    category: "damage",
    found_on: new Date(clock.now + 3_600_000).toISOString().slice(0, 10),
    message: "Le colis est arrivé abîmé.",
    ...(ids ? { attachment_ids: ids } : {}),
  });
const opened = async (who: Who, ids?: string[]) => {
  const r = await open(who, await order(who), ids);
  expect(r.statusCode, JSON.stringify(r.json())).toBe(201);
  return r.json().ref as string;
};
const say = (who: Who, ref: string, ids?: string[], flags: object = {}) =>
  call("POST", `/v1/tickets/${ref}/messages`, who, {
    message: "Voici la suite.",
    ...(ids ? { attachment_ids: ids } : {}),
    ...flags,
  });
const detail = async (who: Who, ref: string): Promise<Json> => {
  const r = await call("GET", `/v1/tickets/${ref}`, who);
  expect(r.statusCode, JSON.stringify(r.json())).toBe(200);
  matches("/v1/tickets/{id}", "get", r);
  return r.json();
};
const staffView = async (who: Who, ref: string): Promise<Json> => {
  const r = await call("GET", `/v1/tickets/${ref}/staff-view`, who);
  expect(r.statusCode, JSON.stringify(r.json())).toBe(200);
  matches("/v1/tickets/{id}/staff-view", "get", r);
  return r.json();
};
const idsOf = (message: Json) => (message.attachments as Json[]).map((a) => a.id);
const download = (who: Who | undefined, ref: string, id: string) =>
  call("GET", `/v1/tickets/${ref}/attachments/${id}`, who);
const messages = () => count("core.ticket_messages");

describe("ESP-06 GH-413: uploading an attachment", () => {
  it("ESP-06 T30: the upload answers the id, the cleaned name, the type read from the bytes and the size", async () => {
    const me = await account("individual");
    const part = png("../../صورة.exe");
    const r = await upload(me, [part]);
    expect(r.statusCode, r.rawPayload.toString()).toBe(201);
    matches("/v1/ticket-attachments", "post", r);
    expect(r.json()).toEqual({
      id: r.json().id,
      name: "صورة.exe.png",
      content_type: "image/png",
      size_bytes: part.bytes.length,
    });
    const row = await one(
      "select storage_key, scanned_at, refused_at, file_name from core.files where id = $1",
      [r.json().id],
    );
    expect(row.storage_key).toMatch(/^claim\//);
    expect(row.scanned_at).not.toBeNull();
    expect(files.objects.get(row.storage_key)!.bytes.equals(part.bytes)).toBe(true);
  });

  it("ESP-06: 400 on the file (none, two, HTML named .png, one byte over 5 MB); 5 MB exactly passes", async () => {
    const me = await account("individual");
    const scans = scanner.scanned.length;
    const objects = files.objects.size;
    expect(errorOf(await upload(me, []))).toEqual([
      400,
      "VALIDATION_FAILED",
      field("file", "required"),
    ]);
    expect(errorOf(await upload(me, [png(), png()]))).toEqual([
      400,
      "VALIDATION_FAILED",
      field("file", "tooMany"),
    ]);
    const html = { bytes: Buffer.from("<!doctype html><script>x</script>"), filename: "a.png" };
    expect(errorOf(await upload(me, [html]))).toEqual([
      400,
      "VALIDATION_FAILED",
      field("file", "badType"),
    ]);
    expect(errorOf(await upload(me, [pdf("a.pdf", MB5 + 1)]))).toEqual([
      400,
      "VALIDATION_FAILED",
      field("file", "tooLarge"),
    ]);
    expect([scanner.scanned.length, files.objects.size]).toEqual([scans, objects]);
    // SEC10: a PDF that cannot be rebuilt, known after the scan.
    const broken = { bytes: fileOf(SAMPLES["application/pdf"], 3_000), filename: "a.pdf" };
    const copy = vi.spyOn(PdfCopies.prototype, "copy");
    onTestFinished(() => copy.mockRestore());
    const answer = await upload(me, [broken]);
    expect(copy.mock.calls.map(([, sender]) => sender?.ip)).toEqual(["127.0.0.1"]);
    expect(errorOf(answer)).toEqual([400, "VALIDATION_FAILED", field("file", "pdfRefused")]);
    expect(files.objects.size).toBe(objects);
    expect((await upload(me, [pdf("a.pdf", MB5)])).statusCode).toBe(201);
  });

  it("T59 ESP-06: EICAR is 422, clamd down and store down are 503 naming their cause, nothing stored", async () => {
    const me = await account("individual");
    const before = [files.objects.size, await count("core.claim_uploads")];
    const virus = { bytes: Buffer.concat([SAMPLES["application/pdf"], Buffer.from(EICAR)]) };
    expect(errorOf(await upload(me, [virus]))).toEqual([
      422,
      "RULE_REFUSED",
      field("file", "infected"),
    ]);
    scanner.down = true;
    expect(errorOf(await upload(me, [png()]))).toEqual([
      503,
      "PROVIDER_UNAVAILABLE",
      field("file", "scanUnavailable"),
    ]);
    scanner.down = false;
    files.down = true;
    expect(errorOf(await upload(me, [png()]))).toEqual([
      503,
      "PROVIDER_UNAVAILABLE",
      field("file", "storeUnavailable"),
    ]);
    files.down = false;
    expect([files.objects.size, await count("core.claim_uploads")]).toEqual(before);
  });

  it("ESP-06: a failed database write removes the object", async () => {
    const me = await account("individual");
    const objects = files.objects.size;
    await q(
      `create function public.boom() returns trigger language plpgsql as $$ begin raise exception 'boom'; end $$`,
    );
    await q(
      "create trigger boom before insert on core.claim_uploads for each row execute function public.boom()",
    );
    try {
      expect((await upload(me, [png()])).statusCode).toBe(500);
    } finally {
      await q("drop trigger boom on core.claim_uploads");
      await q("drop function public.boom()");
    }
    expect(files.objects.size).toBe(objects);
  });

  it(`ESP-06: at ${CLAIM_UPLOADS_UNSENT_MAX} unsent uploads the next is 422 tooManyUnsent, before the scan`, async () => {
    const me = await account("individual");
    const first = await up(me);
    for (let i = 1; i < CLAIM_UPLOADS_UNSENT_MAX; i += 1) await up(me);
    const scans = scanner.scanned.length;
    expect(errorOf(await upload(me, [png()]))).toEqual([
      422,
      "RULE_REFUSED",
      field("file", "tooManyUnsent"),
    ]);
    expect(scanner.scanned.length).toBe(scans);
    // one sent frees one place; another account is not concerned
    await opened(me, [first]);
    await up(me);
    await up(await account("individual"));
    // full again; those past the kept time no longer count while they wait for the daily erasure
    expect((await upload(me, [png()])).statusCode).toBe(422);
    await q(
      "update core.claim_uploads set created_at = created_at - make_interval(hours => $2) where account_id = $1",
      [me.id, CLAIM_UPLOAD_KEEP_HOURS + 1],
    );
    await up(me);
  });

  it("ESP-06 R202: the same key and file answer the first 201 and store nothing more", async () => {
    const me = await account("individual");
    const key = randomUUID();
    const part = png();
    const first = await upload(me, [part], key);
    const objects = files.objects.size;
    const second = await upload(me, [part], key);
    expect([second.statusCode, second.json()]).toEqual([201, first.json()]);
    expect(files.objects.size).toBe(objects);
    expect(await count("core.claim_uploads where account_id = $1", [me.id])).toBe(1);
  });

  it("DR21 EX10: customers and the four writing roles upload; the other roles are 403, no session 401", async () => {
    for (const role of ["individual", "merchant", ...HANDLERS])
      expect((await upload(await account(role), [png()])).statusCode, role).toBe(201);
    for (const role of ["management", "logistics", "accountant", "driver", "hr", "cashier"])
      expect((await upload(await account(role), [png()])).statusCode, role).toBe(403);
    expect((await upload(undefined, [png()])).statusCode).toBe(401);
  });
});

describe("ESP-06 BO-12 GH-413: sending and reading", () => {
  it("T30: files go with the claim, the answers and a note; the customer never gets the note's; both still read them once archived", async () => {
    const me = await account("individual");
    const agent = await account("agent");
    const [a, b] = [await up(me, pdf("facture.pdf")), await up(me, png("colis.png"))];
    const ref = await opened(me, [b, a]);

    let staff = await staffView(agent, ref);
    expect(idsOf(staff.messages[0])).toEqual([b, a]); // the order sent
    expect(staff.messages[0].attachments[0]).toEqual({
      id: b,
      name: "colis.png",
      content_type: "image/png",
      size_bytes: 2_000,
    });

    clock.now += 1000; // messages are listed by their time
    const c = await up(agent, pdf("constat.pdf"));
    const answer = await say(agent, ref, [c]);
    expect(answer.statusCode, JSON.stringify(answer.json())).toBe(201);
    matches("/v1/tickets/{id}/messages", "post", answer);
    expect(idsOf(answer.json())).toEqual([c]);
    clock.now += 1000; // messages are listed by their time
    const d = await up(agent, pdf("interne.pdf"));
    const note = await say(agent, ref, [d], { internal: true });
    expect(idsOf(note.json())).toEqual([d]);

    const mine = await detail(me, ref);
    expect(mine.messages.map(idsOf)).toEqual([[b, a], [c]]);
    expect(JSON.stringify(mine)).not.toContain(d);
    expect(errorOf(await download(me, ref, d))).toEqual([404, "NOT_FOUND", []]);
    staff = await staffView(agent, ref);
    expect(staff.messages.map(idsOf)).toEqual([[b, a], [c], [d]]);

    const file = await download(me, ref, a);
    expect(file.statusCode).toBe(200);
    // SEC10: the copy of the PDF, not the file sent.
    expect(file.rawPayload.equals(Buffer.from(await rebuildPdf(pdf().bytes, 50)))).toBe(true);
    expect(file.headers["content-type"]).toBe("application/pdf");
    expect(file.headers["cache-control"]).toBe("private, no-store");
    expect(file.headers["x-content-type-options"]).toBe("nosniff");
    expect(file.headers["content-disposition"]).toBe(
      `attachment; filename="facture.pdf"; filename*=UTF-8''facture.pdf`,
    );
    expect(String(file.headers["content-security-policy"] ?? "")).not.toContain("*");

    expect(
      (await call("PATCH", `/v1/tickets/${ref}`, agent, { state: "resolved" })).statusCode,
    ).toBe(200);
    clock.now += 31 * DAY;
    expect((await detail(me, ref)).state).toBe("archived");
    for (const [who, id] of [
      [me, a],
      [me, c],
      [agent, d],
    ] as const)
      expect((await download(who, ref, id)).statusCode).toBe(200);
    const late = await up(me);
    expect(errorOf(await say(me, ref, [late]))).toEqual([
      409,
      "STATE_CONFLICT",
      field("status", "archived"),
    ]);
  });

  it("ESP-06: the name is quoted safely in Content-Disposition", async () => {
    const me = await account("individual");
    // the header's own escaping: the name received is `été "1".png`
    const id = await up(me, png(String.raw`été \"1\".png`));
    const ref = await opened(me, [id]);
    expect((await download(me, ref, id)).headers["content-disposition"]).toBe(
      `attachment; filename="_t_ _1_.png"; filename*=UTF-8''%C3%A9t%C3%A9%20%221%22.png`,
    );
  });

  it("ESP-06: an id that is unknown, a colleague's, a stranger's, sent or expired is 422 attachmentNotFound, nothing written", async () => {
    const boss = await account("merchant");
    const colleague = await account("merchant", boss.company!);
    const stranger = await account("individual");
    const agent = await account("agent");
    const used = await up(boss);
    const ref = await opened(boss, [used]);
    const expired = await up(boss);
    await q("update core.claim_uploads set created_at = $2 where file_id = $1", [
      expired,
      new Date(clock.now - DAY - 1000).toISOString(),
    ]);
    const good = await up(boss);
    const code = await order(boss);
    const before = [
      await count("core.tickets"),
      await messages(),
      await count("core.ticket_files"),
    ];
    for (const bad of [
      randomUUID(),
      await up(colleague),
      await up(stranger),
      used,
      expired,
      await up(agent),
    ])
      for (const res of [await say(boss, ref, [good, bad]), await open(boss, code, [good, bad])])
        expect(errorOf(res)).toEqual([
          422,
          "RULE_REFUSED",
          field("attachment_ids", "attachmentNotFound"),
        ]);
    // the same id twice in two spellings passes the contract's uniqueItems and is refused too
    expect((await say(boss, ref, [good, good.toUpperCase()])).statusCode).toBe(422);
    expect([
      await count("core.tickets"),
      await messages(),
      await count("core.ticket_files"),
    ]).toEqual(before);
    // staff alike, with their own refusal path
    expect(errorOf(await say(agent, ref, [good]))).toEqual([
      422,
      "RULE_REFUSED",
      field("attachment_ids", "attachmentNotFound"),
    ]);
    expect((await say(boss, ref, [good])).statusCode).toBe(201);
  });

  it("ESP-06: 6 ids or a repeated id are 400; an empty list is taken", async () => {
    const me = await account("individual");
    const ref = await opened(me, []);
    const ids = Array.from({ length: 6 }, () => randomUUID());
    expect((await say(me, ref, ids)).statusCode).toBe(400);
    expect((await say(me, ref, [ids[0]!, ids[0]!])).statusCode).toBe(400);
    const r = await say(me, ref, []);
    expect(r.json().attachments).toEqual([]);
    const five: string[] = [];
    for (let i = 0; i < 5; i += 1) five.push(await up(me));
    expect(idsOf((await say(me, ref, five)).json())).toEqual(five);
  });

  it("BO-12: a staff member opens a claim with a file, on the phone", async () => {
    const me = await account("individual");
    const agent = await account("agent");
    const id = await up(agent, pdf());
    const r = await open(agent, await order(me), [id]);
    expect(r.statusCode, JSON.stringify(r.json())).toBe(201);
    expect((await detail(me, r.json().ref)).messages.map(idsOf)).toEqual([[id]]);
  });

  it("ESP-06 R804: a resolved claim refuses the answer and leaves the upload usable after the reopening", async () => {
    const me = await account("individual");
    const agent = await account("agent");
    const ref = await opened(me);
    await call("PATCH", `/v1/tickets/${ref}`, agent, { state: "resolved" });
    const id = await up(me);
    for (const who of [me, agent]) {
      const file = who === me ? id : await up(agent);
      expect(errorOf(await say(who, ref, [file]))).toEqual([
        409,
        "STATE_CONFLICT",
        field("status", "resolved"),
      ]);
      expect(await count("core.claim_uploads where file_id = $1", [file])).toBe(1);
    }
    expect((await call("POST", `/v1/tickets/${ref}/reopen`, me)).statusCode).toBe(200);
    expect(idsOf((await say(me, ref, [id])).json())).toEqual([id]);
  });

  it("EX10: another individual, another company and a removed member see nothing; a colleague reads", async () => {
    const boss = await account("merchant");
    const colleague = await account("merchant", boss.company!);
    const other = await account("merchant");
    const person = await account("individual");
    const id = await up(boss);
    const ref = await opened(boss, [id]);
    expect((await download(colleague, ref, id)).statusCode).toBe(200);
    expect((await detail(colleague, ref)).messages.map(idsOf)).toEqual([[id]]);
    for (const who of [other, person]) {
      expect((await download(who, ref, id)).statusCode).toBe(404);
      expect((await call("GET", `/v1/tickets/${ref}`, who)).statusCode).toBe(404);
    }
    await q("update core.company_members set removed_at = now() where account_id = $1", [
      colleague.id,
    ]);
    // no membership, no session
    expect((await download(colleague, ref, id)).statusCode).toBe(401);
    expect((await call("GET", "/v1/tickets", colleague)).statusCode).toBe(401);
    // and the definers themselves refuse, whatever session reaches them
    const c = new pg.Client({ connectionString: testDb.url("fastgo_app") });
    await c.connect();
    try {
      await c.query(
        "select set_config('app.user_id', $1, false), set_config('app.company_id', $2, false), set_config('app.role', 'merchant', false)",
        [colleague.id, boss.company],
      );
      await expect(
        c.query("select * from core.claim_attachment_file($1, $2)", [ref, id]),
      ).rejects.toMatchObject({ code: "P0002" });
      expect((await c.query("select * from core.claim_attachments($1)", [ref])).rows).toEqual([]);
    } finally {
      await c.end();
    }
  });

  it("DR21: the seven staff roles read, driver and hr are 403, no session 401", async () => {
    const me = await account("individual");
    const id = await up(me);
    const ref = await opened(me, [id]);
    for (const role of STAFF_READERS)
      expect((await download(await account(role), ref, id)).statusCode, role).toBe(200);
    for (const role of ["driver", "hr", "cashier"])
      expect((await download(await account(role), ref, id)).statusCode, role).toBe(403);
    expect((await download(undefined, ref, id)).statusCode).toBe(401);
  });

  it("T59 ESP-06 EX10: an id of another claim, an unsent upload and an unknown claim are 404; a store outage is 503", async () => {
    const me = await account("individual");
    const agent = await account("agent");
    const id = await up(me);
    const ref = await opened(me, [id]);
    const second = await opened(me);
    const unsent = await up(me);
    for (const who of [me, agent]) {
      expect((await download(who, second, id)).statusCode).toBe(404);
      expect((await download(who, ref, unsent)).statusCode).toBe(404);
      expect((await download(who, "T-999999", id)).statusCode).toBe(404);
    }
    files.down = true;
    expect(errorOf(await download(me, ref, id))).toEqual([
      503,
      "PROVIDER_UNAVAILABLE",
      field("file", "storeUnavailable"),
    ]);
  });
});

/** A contact request with a file, as the public form leaves it (no verdict yet). */
async function contactWithFile(bytes: Buffer = SAMPLES["application/pdf"]) {
  const key = files.newKey("contact");
  await files.put(key, bytes, "application/pdf");
  const { o_ref: ref } = await one(
    `select o_ref from core.create_contact_request('question', 'Visiteur Test', '+21620000088', 'visiteur@example.tn', null,
       'Une question', $1, 'application/pdf', $2, $3, now())`,
    [key, bytes.length, "a".repeat(64)],
  );
  const { file_id: id } = await one(
    "select f.file_id from core.ticket_files f join core.tickets t on t.id = f.ticket_id where t.ref = $1",
    [ref],
  );
  return { ref: ref as string, id: id as string, key, bytes };
}
const verdict = (id: string) =>
  one("select scanned_at, refused_at from core.files where id = $1", [id]);
const refusals = (ref: string) =>
  q(
    "select actor_id, details from gestion.audit_events where action = 'contact.fileRefused' and entity_id = $1",
    [ref],
  ).then((r) => r.rows as Json[]);

describe("BO-12 GH-413: the file of a contact request", () => {
  it("DR21: the four handlers see it and read it; it is scanned on the first opening only", async () => {
    const c = await contactWithFile();
    const agent = await account("agent");
    expect((await staffView(agent, c.ref)).contact).toMatchObject({
      has_file: true,
      file: {
        id: c.id,
        name: `${c.ref}.pdf`,
        content_type: "application/pdf",
        size_bytes: c.bytes.length,
        state: "unscanned",
      },
    });
    const scans = scanner.scanned.length;
    for (const role of HANDLERS) {
      const r = await download(await account(role), c.ref, c.id);
      expect([r.statusCode, r.rawPayload.equals(c.bytes)], role).toEqual([200, true]);
      expect(r.headers["content-disposition"]).toContain(`filename="${c.ref}.pdf"`);
    }
    expect(scanner.scanned.length).toBe(scans + 1);
    expect((await staffView(agent, c.ref)).contact.file.state).toBe("clean");
    for (const role of ["management", "logistics", "accountant", "individual", "merchant"])
      expect((await download(await account(role), c.ref, c.id)).statusCode, role).toBe(404);
  });

  it("T59 BO-12: scanner down is 503 and nothing is written", async () => {
    const c = await contactWithFile();
    scanner.down = true;
    expect(errorOf(await download(await account("agent"), c.ref, c.id))).toEqual([
      503,
      "PROVIDER_UNAVAILABLE",
      field("file", "scanUnavailable"),
    ]);
    expect(await verdict(c.id)).toEqual({ scanned_at: null, refused_at: null });
  });

  it("BO-12: an infected file is refused, audited without key or name, erased by the worker, and not scanned again", async () => {
    const c = await contactWithFile(
      Buffer.concat([SAMPLES["application/pdf"], Buffer.from(EICAR)]),
    );
    const agent = await account("agent");
    const refused = [422, "RULE_REFUSED", field("file", "infected")];
    expect(errorOf(await download(agent, c.ref, c.id))).toEqual(refused);
    const scans = scanner.scanned.length;
    expect(errorOf(await download(agent, c.ref, c.id))).toEqual(refused);
    expect(scanner.scanned.length).toBe(scans);
    expect((await verdict(c.id)).refused_at).not.toBeNull();
    expect((await staffView(agent, c.ref)).contact.file.state).toBe("infected");
    expect(await refusals(c.ref)).toEqual([{ actor_id: agent.id, details: {} }]);
    await runProofFileErasure(workerDb, files);
    expect(files.objects.has(c.key)).toBe(false);
    expect(errorOf(await download(agent, c.ref, c.id))).toEqual(refused);
  });

  it("BO-12: a note on a contact request takes a file; has_file and file stay the form's; an answer to the visitor keeps the upload", async () => {
    const agent = await account("agent");
    const { ref } = await one(
      "insert into core.tickets (category, created_at, updated_at) values ('contact', now(), now()) returning ref",
    );
    await q(
      `insert into core.ticket_contacts (ticket_id, request_type, name, phone_e164, email)
       select id, 'question', 'Visiteur Test', '+21620000088', 'visiteur@example.tn' from core.tickets where ref = $1`,
      [ref],
    );
    const id = await up(agent);
    expect(errorOf(await say(agent, ref, [id]))).toEqual([
      422,
      "RULE_REFUSED",
      field("internal", "noClientChannel"),
    ]);
    expect((await say(agent, ref, [id], { internal: true })).statusCode).toBe(201);
    const view = await staffView(agent, ref);
    expect(view.contact).toMatchObject({ has_file: false, file: null });
    expect(view.messages.map(idsOf)).toEqual([[id]]);
    expect((await download(await account("management"), ref, id)).statusCode).toBe(404);
  });
});

const age = (file: string, hours: number) =>
  q(
    "update core.claim_uploads set created_at = now() - make_interval(hours => $2) where file_id = $1",
    [file, hours],
  );
const keyOf = async (id: string) =>
  (await one("select storage_key from core.files where id = $1", [id])).storage_key as string;

describe("ESP-06 D9 GH-413: the worker erases the uploads never sent", () => {
  it("ESP-06: older than 24 h and unsent goes; young, sent and contact files stay", async () => {
    const me = await account("individual");
    const [old, young, sent] = [await up(me), await up(me), await up(me)];
    await opened(me, [sent]);
    const contact = await contactWithFile();
    await age(old, 25);
    await age(young, 23);
    const keys = [await keyOf(old), await keyOf(young), await keyOf(sent), contact.key];
    await runProofFileErasure(workerDb, files);
    expect(keys.map((k) => files.objects.has(k))).toEqual([false, true, true, true]);
    expect(
      await count("core.files where id = any($1::uuid[])", [[old, young, sent, contact.id]]),
    ).toBe(3);
    expect(await count("core.claim_uploads where file_id = any($1::uuid[])", [[old, young]])).toBe(
      1,
    );
    expect(await count("core.outbox where topic = 'file.erase' and processed_at is null")).toBe(0);
    expect(await count("gestion.audit_events where action = 'proof.fileErased'")).toBe(0);
  });

  it("ESP-06: the failure of the proofs' step stops neither the uploads' step nor the drain", async () => {
    const me = await account("individual");
    const old = await up(me);
    await age(old, 25);
    const key = await keyOf(old);
    await q("revoke execute on function core.expire_proof_files(integer) from fastgo_worker");
    try {
      await runProofFileErasure(workerDb, files);
    } finally {
      await q("grant execute on function core.expire_proof_files(integer) to fastgo_worker");
    }
    expect(files.objects.has(key)).toBe(false);
  });

  /** A connection of its own, as the app for one person. */
  async function connect(login: "fastgo_app" | "fastgo_worker", user?: string) {
    const c = new pg.Client({ connectionString: testDb.url(login) });
    await c.connect();
    if (user)
      await c.query(
        "select set_config('app.user_id', $1, false), set_config('app.role', 'individual', false)",
        [user],
      );
    return c;
  }
  const settled = async (work: Promise<unknown>) => {
    let done = false;
    void work.then(
      () => (done = true),
      () => (done = true),
    );
    await new Promise((r) => setTimeout(r, 300));
    return done;
  };
  /** An upload past 24 h by the database's clock, and a send whose API clock is still inside them. */
  async function race() {
    const me = await account("individual");
    const file = await up(me);
    await age(file, 25);
    const code = await order(me);
    const send = (c: pg.Client) =>
      c.query("select core.create_claim($1, 'damage', 'Test', now() - interval '2 hours', $2)", [
        code,
        [file],
      ]);
    return { me, file, send };
  }
  const expire = (c: pg.Client) => c.query("select core.expire_claim_uploads(50) as n");

  it("ESP-06: a send that holds the upload wins over the expiry", async () => {
    const { me, file, send } = await race();
    const app = await connect("fastgo_app", me.id);
    const worker = await connect("fastgo_worker");
    try {
      await app.query("begin");
      await send(app);
      const work = expire(worker);
      expect(await settled(work)).toBe(false);
      await app.query("commit");
      await work;
    } finally {
      await app.end();
      await worker.end();
    }
    expect(await count("core.ticket_files where file_id = $1", [file])).toBe(1);
    expect(await count("core.files where id = $1", [file])).toBe(1);
    expect(files.objects.has(await keyOf(file))).toBe(true);
    expect(await count("core.outbox where topic = 'file.erase' and processed_at is null")).toBe(0);
  });

  it("ESP-06: an expiry that holds the upload wins over the send, which writes nothing", async () => {
    const { me, file, send } = await race();
    const app = await connect("fastgo_app", me.id);
    const worker = await connect("fastgo_worker");
    const tickets = await count("core.tickets");
    try {
      await worker.query("begin");
      await expire(worker);
      const work = send(app);
      const outcome = work.then(
        () => "sent",
        (e: { hint?: string }) => e.hint,
      );
      expect(await settled(work)).toBe(false);
      await worker.query("commit");
      expect(await outcome).toBe("attachmentNotFound");
    } finally {
      await app.end();
      await worker.end();
    }
    expect([await count("core.tickets"), await count("core.files where id = $1", [file])]).toEqual([
      tickets,
      0,
    ]);
    await runProofFileErasure(workerDb, files);
  });
});

describe("GH-413 RV-19 RV-21: the app login reaches none of it directly", () => {
  const asUser = async (user: string, role: string, text: string, values: unknown[] = []) => {
    const c = new pg.Client({ connectionString: testDb.url("fastgo_app") });
    await c.connect();
    try {
      await c.query(
        "select set_config('app.user_id', $1, false), set_config('app.role', $2, false)",
        [user, role],
      );
      return await c.query(text, values);
    } finally {
      await c.end();
    }
  };
  const codeOf = (work: Promise<unknown>) =>
    work.then(
      () => "ok",
      (e: { code?: string }) => e.code,
    );

  it("RV-21: no read and no write on the uploads, the links and the file columns, no call of the internal definers", async () => {
    const me = await account("individual");
    const id = await up(me);
    for (const statement of [
      "select * from core.claim_uploads",
      "insert into core.claim_uploads (file_id, account_id, created_at) select file_id, account_id, now() from core.claim_uploads",
      "update core.claim_uploads set created_at = now()",
      "delete from core.claim_uploads",
      "select file_name, refused_at from core.files",
      "update core.files set file_name = 'x', refused_at = null",
      "select message_id, position from core.ticket_files",
      "update core.ticket_files set message_id = null",
      `select core.attach_claim_files(gen_random_uuid(), gen_random_uuid(), array['${id}']::uuid[], now())`,
      "select core.expire_claim_uploads(1)",
    ])
      expect(await codeOf(asUser(me.id, "admin", statement)), statement).toBe("42501");
  });

  it("RV-19: the definers decide on the stored role, not on the session's", async () => {
    const me = await account("individual");
    const thief = await account("individual");
    const driver = await account("driver");
    const id = await up(me);
    const ref = await opened(me, [id]);
    const read = "select * from core.claim_attachment_file($1, $2)";
    expect(await codeOf(asUser(thief.id, "admin", read, [ref, id]))).toBe("P0002");
    expect(await codeOf(asUser(driver.id, "admin", read, [ref, id]))).toBe("P0002");
    expect(
      (await asUser(thief.id, "admin", "select * from core.claim_attachments($1)", [ref])).rows,
    ).toEqual([]);
    const dry = "select * from core.create_claim_upload(null, null, null, null, null, now())";
    expect(await codeOf(asUser(driver.id, "individual", dry))).toBe("42501");
    expect(
      await codeOf(
        asUser(me.id, "admin", "select core.contact_file_verdict($1, $2, 'clean', now())", [
          ref,
          id,
        ]),
      ),
    ).toBe("42501");
  });
});

describe("GH-413: the guards of the definers", () => {
  /** A connection of its own as the app login, the person in the GUCs. */
  async function asApp(user: string) {
    const c = new pg.Client({ connectionString: testDb.url("fastgo_app") });
    await c.connect();
    await c.query(
      "select set_config('app.user_id', $1, false), set_config('app.role', 'individual', false)",
      [user],
    );
    return c;
  }
  /** `times` transactions at once, each held open a moment after its call, so an unlocked read would be shared by all. */
  async function atOnce(times: number, user: string, text: string, values: unknown[]) {
    const clients = await Promise.all(Array.from({ length: times }, () => asApp(user)));
    try {
      return await Promise.all(
        clients.map(async (c) => {
          await c.query("begin");
          try {
            await c.query(text, values);
            await new Promise((r) => setTimeout(r, 300));
            await c.query("commit");
            return "ok";
          } catch (e) {
            await c.query("rollback");
            return (e as { code?: string }).code;
          }
        }),
      );
    } finally {
      await Promise.all(clients.map((c) => c.end()));
    }
  }
  const call1 = async (user: string, text: string, values: unknown[] = []) => {
    const c = await asApp(user);
    try {
      return (await c.query(text, values)).rows as Json[];
    } finally {
      await c.end();
    }
  };
  const write = `select * from core.create_claim_upload('claim/' || gen_random_uuid(), 'image/png', 10, repeat('a', 64), 'a.png', now())`;
  const dry = "select * from core.create_claim_upload(null, null, null, null, null, now())";
  const read = "select * from core.claim_attachment_file($1, $2)";
  const give = (user: string, ref: string, id: string, verdict: string) =>
    call1(user, "select core.contact_file_verdict($1, $2, $3, now()) as kept", [
      ref,
      id,
      verdict,
    ]).then((rows) => rows[0]!.kept as string);
  const erasures = (key: string) =>
    count("core.outbox where topic = 'file.erase' and payload ->> 'storage_key' = $1", [key]);

  it("ESP-06: six writes at once two places under the cap store exactly two (the account lock)", async () => {
    const me = await account("individual");
    for (let i = 0; i < CLAIM_UPLOADS_UNSENT_MAX - 2; i += 1) await call1(me.id, write);
    const outcomes = await atOnce(6, me.id, write, []);
    expect(outcomes.sort()).toEqual(["55000", "55000", "55000", "55000", "ok", "ok"]);
    expect(await count("core.claim_uploads where account_id = $1", [me.id])).toBe(
      CLAIM_UPLOADS_UNSENT_MAX,
    );
  });

  it("BO-12: four infected verdicts at once queue one erasure and write one audit (the file lock)", async () => {
    const c = await contactWithFile();
    const agent = await account("agent");
    const outcomes = await atOnce(
      4,
      agent.id,
      "select core.contact_file_verdict($1, $2, 'infected', now())",
      [c.ref, c.id],
    );
    expect(outcomes).toEqual(["ok", "ok", "ok", "ok"]);
    expect([(await refusals(c.ref)).length, await erasures(c.key)]).toEqual([1, 1]);
  });

  it("BO-12: an infected verdict replaces a clean one, once; a clean one never replaces a refusal", async () => {
    const c = await contactWithFile();
    const agent = await account("agent");
    expect(await give(agent.id, c.ref, c.id, "clean")).toBe("clean");
    expect(await give(agent.id, c.ref, c.id, "infected")).toBe("infected");
    const refused = await verdict(c.id);
    expect(refused).toEqual({ scanned_at: null, refused_at: expect.any(Date) });
    expect(await give(agent.id, c.ref, c.id, "clean")).toBe("infected");
    expect(await give(agent.id, c.ref, c.id, "infected")).toBe("infected");
    expect(await verdict(c.id)).toEqual(refused);
    expect([(await refusals(c.ref)).length, await erasures(c.key)]).toEqual([1, 1]);
  });

  it("BO-12: of two openings scanning at once, clean then infected, the infected one gets no file and neither does a later one", async () => {
    const c = await contactWithFile();
    const agent = await account("agent");
    const answers: ((v: "clean" | "infected") => void)[] = [];
    const spy = vi
      .spyOn(scanner, "scan")
      .mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    const refused = [422, "RULE_REFUSED", field("file", "infected")];
    try {
      // `inject` starts on `then`: start both now.
      const first = download(agent, c.ref, c.id).then((r) => r);
      await vi.waitFor(() => expect(answers).toHaveLength(1));
      const second = download(agent, c.ref, c.id).then((r) => r);
      await vi.waitFor(() => expect(answers).toHaveLength(2));
      answers[0]!("clean");
      expect((await first).statusCode).toBe(200);
      answers[1]!("infected");
      expect(errorOf(await second)).toEqual(refused);
    } finally {
      spy.mockRestore();
    }
    for (const role of HANDLERS)
      expect(errorOf(await download(await account(role), c.ref, c.id)), role).toEqual(refused);
  });

  it("DR21: a closed account is refused by the definers; a suspended customer stays active (0101) and keeps the access", async () => {
    const closed = await account("individual");
    const suspended = await account("individual");
    const cases = [] as { who: Who; ref: string; id: string }[];
    for (const who of [closed, suspended]) {
      const id = await up(who);
      cases.push({ who, id, ref: await opened(who, [id]) });
    }
    for (const c of cases) expect(await call1(c.who.id, read, [c.ref, c.id])).toHaveLength(1);
    await q(
      `update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, email = null,
              google_sub = null, password_hash = null, phone_verified_at = null where id = $1`,
      [closed.id],
    );
    await q(
      "update core.accounts set suspended_at = now(), suspension_reason = 'Essai' where id = $1",
      [suspended.id],
    );
    const [a, b] = cases as [(typeof cases)[0], (typeof cases)[0]];
    await expect(call1(closed.id, dry)).rejects.toMatchObject({ code: "42501" });
    await expect(call1(closed.id, write)).rejects.toMatchObject({ code: "42501" });
    await expect(call1(closed.id, read, [a.ref, a.id])).rejects.toMatchObject({ code: "P0002" });
    expect(await call1(suspended.id, dry)).toHaveLength(1);
    expect(await call1(suspended.id, read, [b.ref, b.id])).toHaveLength(1);
  });

  it("T30: claim_attachments, called directly, never lists the file of an internal note", async () => {
    const me = await account("individual");
    const agent = await account("agent");
    const sent = await up(me);
    const ref = await opened(me, [sent]);
    const hidden = await up(agent);
    expect((await say(agent, ref, [hidden], { internal: true })).statusCode).toBe(201);
    const rows = await call1(me.id, "select o_id from core.claim_attachments($1)", [ref]);
    expect(rows).toEqual([{ o_id: sent }]);
  });

  it("ESP-06: the count, the send and the worker all keep an upload for CLAIM_UPLOAD_KEEP_HOURS", async () => {
    const me = await account("individual");
    const young = await up(me);
    const old = await up(me);
    // six minutes inside and six minutes past the kept time
    const aged = (file: string, minutes: number) =>
      q(
        "update core.claim_uploads set created_at = now() - make_interval(mins => $2) where file_id = $1",
        [file, minutes],
      );
    await aged(young, CLAIM_UPLOAD_KEEP_HOURS * 60 - 6);
    await aged(old, CLAIM_UPLOAD_KEEP_HOURS * 60 + 6);
    for (let i = 0; i < CLAIM_UPLOADS_UNSENT_MAX - 2; i += 1) await call1(me.id, write);
    await call1(me.id, write); // the old one does not count: one place left
    await expect(call1(me.id, write)).rejects.toMatchObject({ code: "55000" });
    const send = "select core.create_claim($1, 'damage', 'Test', now(), $2)";
    const code = await order(me);
    await expect(call1(me.id, send, [code, [old]])).rejects.toMatchObject({ code: "22023" });
    const worker = new pg.Client({ connectionString: testDb.url("fastgo_worker") });
    await worker.connect();
    try {
      await worker.query("select core.expire_claim_uploads(1000)");
    } finally {
      await worker.end();
    }
    expect([
      await count("core.files where id = $1", [young]),
      await count("core.files where id = $1", [old]),
    ]).toEqual([1, 0]);
    await call1(me.id, send, [code, [young]]);
    await runProofFileErasure(workerDb, files);
  });
});

const usageOf = async (area: string) =>
  Number(
    (await one("select o_bytes from core.public_upload_usage($1) where o_area = $2", [
      new Date(clock.now).toISOString(),
      area,
    ]))!.o_bytes,
  );

describe("#497: the ceiling of the claim files waiting to be sent", () => {
  it("ESP-06 #497: one byte over is 503 `storageFull` before the scan, nothing stored, and the 503 is not replayed; exactly at it passes", async () => {
    const who = await account("individual");
    const part = png();
    const used = await usageOf("claimUploads");
    ceilings.claimUploads = used + part.bytes.length - 1;
    const before = [scanner.scanned.length, files.objects.size, await count("core.files")];
    const key = randomUUID();
    const full = await upload(who, [part], key);
    expect(errorOf(full)).toEqual([503, "PROVIDER_UNAVAILABLE", field("file", "storageFull")]);
    // The contract's 503 body allows `fields` (the response is a $ref, which `matches` does not follow).
    const body = ajv.compile({
      $ref: "#/components/schemas/ProviderUnavailableBody",
      components: spec.components,
    });
    expect(body(full.json()) ? true : JSON.stringify(body.errors)).toBe(true);
    expect([scanner.scanned.length, files.objects.size, await count("core.files")]).toEqual(before);
    ceilings.claimUploads = used + part.bytes.length;
    ceilings.driverApplications = 0;
    ceilings.contact = 0;
    expect((await upload(who, [part], key)).statusCode).toBe(201);
  });

  it("ESP-06 #497: a file that was sent no longer counts", async () => {
    const who = await account("individual");
    const used = await usageOf("claimUploads");
    const part = png();
    const id = await up(who, part);
    expect(await usageOf("claimUploads")).toBe(used + part.bytes.length);
    await opened(who, [id]);
    expect(await usageOf("claimUploads")).toBe(used);
  });
});

import { createHash, randomUUID } from "node:crypto";
import { MAX_ATTACHMENT_BYTES } from "@fastgo/domain";
import { GetObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { claimsOptions } from "../claims/wiring.ts";
import { MemoryFileStore } from "../files/file-store.ts";
import { FakeScanner } from "../files/scan.ts";
import { AltchaCaptcha, type CaptchaChallenge, RedisUsedAnswers } from "../contact/captcha.ts";
import { fileOf, type FormFile, multipartForm } from "../contact/multipart-form.ts";
import { runContactReceipts } from "../contact/receipt-email.ts";
import { contactOptions } from "../contact/wiring.ts";
import { Db } from "../db/index.ts";
import { type FileStore, FileStoreUnavailable, S3FileStore } from "../files/file-store.ts";
import { rebuildPdf } from "../files/pdf-rebuild.ts";
import { pdfOf, SAMPLES } from "../files/samples.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { type Email, EmailSender } from "../mail/sender.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { PROVISIONAL } from "../provisional.ts";
import { startRedis, startS3, startTestDb, type TestDb } from "./harness.ts";

// GH-27 (FE-06) over HTTP with the real guard, parser, idempotency store, Redis, PostgreSQL, the real ALTCHA check (a small maxnumber so
// the test solves quickly) and a real S3-compatible store (SeaweedFS, the image of infra/compose). The database side alone is in
// contact-db.int.test.ts.

const ORIGIN = "https://gofast.example";
const HMAC = "h".repeat(40);
const TTL_MS = PROVISIONAL.captchaTtlMinutes * 60_000;

/** A store whose target can be swapped: the real S3, or the same S3 client pointed at a closed port (a store that is down). */
class SwitchStore implements FileStore {
  constructor(public target: FileStore) {}
  newKey(prefix: string) {
    return this.target.newKey(prefix);
  }
  put(key: string, bytes: Buffer, type: string) {
    return this.target.put(key, bytes, type);
  }
  delete(key: string) {
    return this.target.delete(key);
  }
}

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let stopS3: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
let s3: S3Client;
let bucket: string;
let real: S3FileStore;
let down: S3FileStore;
let store: SwitchStore;
const clock = { now: Date.now() };
const ceilings = { ...PROVISIONAL.publicUploadCeilings } as Record<string, number>;
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const count = async (table: string) =>
  Number((await q(`select count(*) as n from ${table}`)).rows[0].n);

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  const s = await startS3();
  stopS3 = s.stop;
  bucket = s.config.bucket;
  s3 = new S3Client({
    endpoint: s.config.endpoint,
    region: s.config.region,
    forcePathStyle: true,
    credentials: { accessKeyId: s.config.accessKey, secretAccessKey: s.config.secretKey },
  });
  real = new S3FileStore(s.config);
  down = new S3FileStore(
    { ...s.config, endpoint: "http://127.0.0.1:9" },
    { connectMs: 500, requestMs: 1_000 },
  );
  store = new SwitchStore(real);
  appDb = new Db(testDb.url("fastgo_app"), 6);
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const now = () => new Date(clock.now);
  const captcha = new AltchaCaptcha({
    hmacKey: HMAC,
    ttlMs: TTL_MS,
    maxNumber: 2_000,
    used: new RedisUsedAnswers(redis),
  });
  const merged = mergeOptions(
    auth,
    claimsOptions({
      db: appDb,
      redis,
      now,
      attachments: { files: new MemoryFileStore(), scanner: new FakeScanner() },
    }),
    contactOptions({
      ...deps,
      altchaHmacKey: HMAC,
      files: store,
      captcha,
      now,
      uploadCeilings: ceilings as typeof PROVISIONAL.publicUploadCeilings,
    }),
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
}, 300_000);
afterAll(async () => {
  await app?.close();
  await appDb?.close();
  real?.destroy();
  down?.destroy();
  s3?.destroy();
  redis?.disconnect();
  await stopRedis?.();
  await stopS3?.();
  await testDb?.stop();
});

/** Review S3: the store keeps the object but its answer is lost (a timeout after the write). */
class LostAnswerStore implements FileStore {
  constructor(private readonly target: FileStore) {}
  newKey(prefix: string) {
    return this.target.newKey(prefix);
  }
  async put(key: string, bytes: Buffer, type: string) {
    await this.target.put(key, bytes, type);
    throw new FileStoreUnavailable(new Error("answer lost"));
  }
  delete(key: string) {
    return this.target.delete(key);
  }
}

let ipSeq = 0;
let ip = "10.27.0.1";
beforeEach(() => {
  clock.now = Date.now();
  store.target = real;
  Object.assign(ceilings, PROVISIONAL.publicUploadCeilings);
  ipSeq += 1;
  ip = `10.27.${Math.floor(ipSeq / 250)}.${(ipSeq % 250) + 1}`; // one IP per test: the per-IP limits do not leak between tests
});

type Res = { statusCode: number; headers: Record<string, unknown>; json: () => any }; // eslint-disable-line @typescript-eslint/no-explicit-any
const challenge = async (): Promise<CaptchaChallenge> => {
  const res = (await app.inject({
    method: "GET",
    url: "/v1/captcha-challenges",
    remoteAddress: ip,
  })) as unknown as Res;
  expect(res.statusCode).toBe(200);
  return res.json() as CaptchaChallenge;
};
/** What the widget does: find the number, send base64 JSON. */
const solve = (c: CaptchaChallenge): string => {
  for (let n = 0; n <= c.maxnumber; n += 1)
    if (
      createHash("sha256")
        .update(c.salt + n)
        .digest("hex") === c.challenge
    )
      return Buffer.from(
        JSON.stringify({
          algorithm: c.algorithm,
          challenge: c.challenge,
          number: n,
          salt: c.salt,
          signature: c.signature,
        }),
      ).toString("base64");
  throw new Error("unsolvable");
};
const solved = async () => solve(await challenge());
const fields = (altcha: string, over: Record<string, string> = {}) => ({
  type: "claim",
  name: "Salma Test",
  phone: "+21620111222",
  email: "salma@example.tn",
  message: "Mon colis est arrivé abîmé.",
  altcha,
  ...over,
});
const send = (
  form: { payload: Buffer; headers: Record<string, string> },
  opts: { key?: string; headers?: Record<string, string> } = {},
): Promise<Res> =>
  app.inject({
    method: "POST",
    url: "/v1/contact-requests",
    remoteAddress: ip,
    payload: form.payload,
    headers: { ...form.headers, "idempotency-key": opts.key ?? randomUUID(), ...opts.headers },
  }) as unknown as Promise<Res>;
const jpeg = (size: number, filename = "photo.jpg"): FormFile => ({
  filename,
  type: "image/jpeg",
  bytes: fileOf(SAMPLES["image/jpeg"], size),
});

async function objects(): Promise<string[]> {
  const out = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: "contact/" }));
  return (out.Contents ?? []).map((o) => o.Key as string).sort();
}
const state = async () => ({
  tickets: await count("core.tickets"),
  messages: await count("core.ticket_messages"),
  contacts: await count("core.ticket_contacts"),
  files: await count("core.files"),
  objects: (await objects()).length,
});
/** RV-22: a refusal leaves the database and the bucket as they were. */
async function refusedWithNothingStored(
  form: () => Promise<Res>,
  status: number,
  field?: { name: string; reason: string },
) {
  const before = await state();
  const res = await form();
  expect(res.statusCode, JSON.stringify(res.json())).toBe(status);
  if (field) expect(res.json().error.fields).toContainEqual(field);
  expect(await state()).toEqual(before);
  return res;
}

describe("GH-27 FE-06: the contact form, end to end", () => {
  it("201: a solved challenge, a 5 MB file (exactly), one ticket, the object in the bucket with the sha256 recorded", async () => {
    const before = await objects();
    const bytes = fileOf(SAMPLES["image/jpeg"], MAX_ATTACHMENT_BYTES);
    const res = await send(
      multipartForm(fields(await solved(), { tracking_code: "fg-zzzz-0000" }), [
        { filename: "a.jpg", type: "image/jpeg", bytes },
      ]),
    );
    expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
    const { reference, received_at } = res.json();
    expect(reference).toMatch(/^T-[0-9]{4,}$/);
    expect(received_at).toBe(new Date(clock.now).toISOString());
    const row = (
      await q(
        `select t.category, t.opened_by, t.order_id, c.tracking_code, f.storage_key, f.mime_type, f.size_bytes, f.sha256, f.scanned_at
           from core.tickets t join core.ticket_contacts c on c.ticket_id = t.id
           join core.ticket_files l on l.ticket_id = t.id join core.files f on f.id = l.file_id where t.ref = $1`,
        [reference],
      )
    ).rows[0];
    expect(row).toMatchObject({
      category: "contact",
      opened_by: null,
      order_id: null,
      tracking_code: "FG-ZZZZ-0000",
      mime_type: "image/jpeg",
      size_bytes: MAX_ATTACHMENT_BYTES,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      scanned_at: null,
    });
    expect((await objects()).filter((k) => !before.includes(k))).toEqual([row.storage_key]);
    const stored = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: row.storage_key }));
    expect(Buffer.from(await stored.Body!.transformToByteArray()).equals(bytes)).toBe(true);
    expect(stored.ContentType).toBe("image/jpeg");
  });

  it("SEC10 FE-06: a PDF is stored as a copy that holds its pages only; one that cannot be rebuilt is 400 and the answer still works", async () => {
    const answer = await solved();
    const form = (bytes: Buffer) =>
      send(multipartForm(fields(answer), [{ filename: "a.pdf", type: "application/pdf", bytes }]));
    await refusedWithNothingStored(() => form(fileOf(SAMPLES["application/pdf"], 3_000)), 400, {
      name: "file",
      reason: "pdfRefused",
    });
    const before = await objects();
    const bytes = pdfOf(9_000, { catalog: "/OpenAction<</S/JavaScript/JS(1)>>" });
    const res = await form(bytes);
    expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
    const [key] = (await objects()).filter((k) => !before.includes(k));
    const stored = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    const copy = Buffer.from(await stored.Body!.transformToByteArray());
    expect(copy.equals(Buffer.from(await rebuildPdf(bytes, 50)))).toBe(true);
    expect(copy.includes("JavaScript")).toBe(false);
    expect(
      (
        await q("select size_bytes::int as size, sha256 from core.files where storage_key = $1", [
          key,
        ])
      ).rows,
    ).toEqual([{ size: copy.length, sha256: createHash("sha256").update(copy).digest("hex") }]);
  });

  it("R804: a contact request keeps the reopening and answer times of the day it was sent", async () => {
    const times = async (days: number, hours: number) =>
      q("update core.pricing_settings set claim_reopen_days = $1, claim_answer_hours = $2", [
        days,
        hours,
      ]);
    await times(3, 6);
    const res = await send(multipartForm(fields(await solved()), []));
    await times(30, 48);
    expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
    const { rows } = await q(
      "select claim_reopen_days, claim_answer_hours from core.tickets where ref = $1",
      [res.json().reference],
    );
    expect(rows).toEqual([{ claim_reopen_days: 3, claim_answer_hours: 6 }]);
  });

  it("400 for 5 MB + 1, with nothing in the database or the bucket", async () => {
    await refusedWithNothingStored(
      async () => send(multipartForm(fields(await solved()), [jpeg(MAX_ATTACHMENT_BYTES + 1)])),
      400,
      {
        name: "file",
        reason: "tooLarge",
      },
    );
  });

  it("400 badType for text named photo.jpg and declared image/jpeg, nothing stored, and the captcha answer still works", async () => {
    const answer = await solved();
    await refusedWithNothingStored(
      () =>
        send(
          multipartForm(fields(answer), [
            {
              filename: "photo.jpg",
              type: "image/jpeg",
              bytes: Buffer.from("this is not a picture"),
            },
          ]),
        ),
      400,
      { name: "file", reason: "badType" },
    );
    expect((await send(multipartForm(fields(answer)))).statusCode).toBe(201);
  });

  it("422 captcha: a signature of another key, a used answer, an expired one; nothing stored", async () => {
    const forged = new AltchaCaptcha({
      hmacKey: "x".repeat(40),
      ttlMs: TTL_MS,
      maxNumber: 2_000,
      used: new RedisUsedAnswers(redis),
    });
    const bad = solve(await forged.challenge(new Date(clock.now)));
    const reason = { name: "captcha", reason: "failed" };
    await refusedWithNothingStored(() => send(multipartForm(fields(bad))), 422, reason);

    const once = await solved();
    expect((await send(multipartForm(fields(once)))).statusCode).toBe(201);
    await refusedWithNothingStored(
      () => send(multipartForm(fields(once, { message: "Encore." }))),
      422,
      reason,
    );

    const late = await solved();
    // The expiry the salt carries (whole seconds): refused at it, accepted one millisecond before.
    const expires =
      Number(/expires=(\d+)/.exec(JSON.parse(Buffer.from(late, "base64").toString()).salt)?.[1]) *
      1000;
    expect(expires).toBeGreaterThan(clock.now + TTL_MS - 1000);
    clock.now = expires;
    await refusedWithNothingStored(
      () => send(multipartForm(fields(late), [jpeg(1000)])),
      422,
      reason,
    );
    clock.now = expires - 1;
    expect((await send(multipartForm(fields(late)))).statusCode).toBe(201);
  });

  it("plan OK note: two parallel submits of one answer, exactly one passes (SET NX), one ticket", async () => {
    const answer = await solved();
    const before = await count("core.tickets");
    const both = await Promise.all([
      send(multipartForm(fields(answer))),
      send(multipartForm(fields(answer, { message: "La même réponse." }))),
    ]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([201, 422]);
    expect(await count("core.tickets")).toBe(before + 1);
  });

  it("review S3: an upload whose answer is lost (the store kept it) leaves no object behind (503)", async () => {
    store.target = new LostAnswerStore(real);
    const before = await state();
    const res = await send(multipartForm(fields(await solved()), [jpeg(2000)]));
    expect(res.statusCode).toBe(503);
    expect(await state()).toEqual(before);
  });

  it("review B1: ensureBucket creates a missing bucket once, then finds it", async () => {
    const fresh = new S3FileStore({
      ...(real as unknown as { config: ConstructorParameters<typeof S3FileStore>[0] }).config,
      bucket: `fresh-${ipSeq}`,
    });
    try {
      expect(await fresh.ensureBucket()).toBe("created");
      expect(await fresh.ensureBucket()).toBe("exists");
      expect(await down.ensureBucket().catch((e: unknown) => e)).toBeInstanceOf(
        FileStoreUnavailable,
      );
    } finally {
      fresh.destroy();
    }
  });

  // The retry itself is shown in src/files/file-store.test.ts (SeaweedFS makes a missing bucket on its own at the first PUT, so this
  // route-level test cannot fail without the fix; it checks the whole route with a bucket nobody made).
  it("review S2: the store started with no bucket after the api booted: the first upload still succeeds (201), the next one too", async () => {
    const late = new S3FileStore({
      ...(real as unknown as { config: ConstructorParameters<typeof S3FileStore>[0] }).config,
      bucket: `late-${ipSeq}`, // never made by ensureBucket: the boot-time call "failed"
    });
    store.target = late;
    try {
      const first = await send(multipartForm(fields(await solved()), [jpeg(2000)]));
      expect(first.statusCode, JSON.stringify(first.json())).toBe(201);
      const second = await send(multipartForm(fields(await solved()), [jpeg(2000)]));
      expect(second.statusCode).toBe(201);
      const keys = (await q("select storage_key from core.files order by created_at desc limit 2"))
        .rows;
      expect(keys).toHaveLength(2);
      for (const row of keys) expect(await late.exists(row.storage_key)).toBe(true);
    } finally {
      store.target = real;
      late.destroy();
    }
  });

  it("422 tracking code, nothing stored, and the same answer works once the code is fixed (given back, RV-22)", async () => {
    const answer = await solved();
    await refusedWithNothingStored(
      () => send(multipartForm(fields(answer, { tracking_code: "FG-12" }), [jpeg(2000)])),
      422,
      {
        name: "tracking_code",
        reason: "trackingInvalid",
      },
    );
    expect(
      (await send(multipartForm(fields(answer, { tracking_code: "" }), [jpeg(2000)]))).statusCode,
    ).toBe(201);
  });

  it("429 per IP after the limit, before the captcha (the answer is not spent), with Retry-After; nothing stored", async () => {
    const limit = PROVISIONAL.contactRequestsPerIp.limit;
    for (let i = 0; i < limit; i += 1)
      expect((await send(multipartForm(fields("bad")))).statusCode).toBe(422);
    const answer = await solved();
    const res = await refusedWithNothingStored(
      () => send(multipartForm(fields(answer), [jpeg(100)])),
      429,
    );
    expect(Number(res.headers["retry-after"])).toBeGreaterThan(0);
    ip = "10.27.250.1";
    expect((await send(multipartForm(fields(answer)))).statusCode).toBe(201);
  });

  it("the challenges are limited per IP too", async () => {
    for (let i = 0; i < PROVISIONAL.captchaChallengesPerIp.limit; i += 1) await challenge();
    const res = (await app.inject({
      method: "GET",
      url: "/v1/captcha-challenges",
      remoteAddress: ip,
    })) as unknown as Res;
    expect([res.statusCode, res.json().error.code]).toEqual([429, "TOO_MANY_ATTEMPTS"]);
  });

  it("R202: the same key and the same form replay the first answer with one ticket; the same key with another body is KEY_REUSED", async () => {
    const key = randomUUID();
    const form = multipartForm(fields(await solved()), [jpeg(3000)]);
    const before = await state();
    const a = await send(form, { key });
    const b = await send(form, { key });
    expect([a.statusCode, b.statusCode]).toEqual([201, 201]);
    expect(b.json()).toEqual(a.json());
    expect(await state()).toEqual({
      ...before,
      tickets: before.tickets + 1,
      messages: before.messages + 1,
      contacts: before.contacts + 1,
      files: before.files + 1,
      objects: before.objects + 1,
    });
    const other = await send(multipartForm(fields(await solved()), [jpeg(3000)]), { key });
    expect([other.statusCode, other.json().error.code]).toEqual([409, "KEY_REUSED"]);
  });

  it("503 when the store is down: no row, no object, and the same answer works when it is back", async () => {
    const answer = await solved();
    store.target = down;
    await refusedWithNothingStored(() => send(multipartForm(fields(answer), [jpeg(1000)])), 503);
    store.target = real;
    expect((await send(multipartForm(fields(answer), [jpeg(1000)]))).statusCode).toBe(201);
  });

  it("a failed insert leaves no orphan object (the object is deleted) and answers 500 with no table name", async () => {
    const fn =
      "core.create_contact_request(text, text, text, text, text, text, text, text, integer, text, timestamptz, text, boolean)";
    await q(`revoke execute on function ${fn} from fastgo_app`);
    try {
      const res = await refusedWithNothingStored(
        async () => send(multipartForm(fields(await solved()), [jpeg(1000)])),
        500,
      );
      expect(JSON.stringify(res.json())).not.toMatch(/create_contact_request|ticket|permission/);
    } finally {
      await q(`grant execute on function ${fn} to fastgo_app`);
    }
  });

  it("the owner of the order a request names does not see it among their claims, cannot read or answer it", async () => {
    const owner = (
      await q(
        `insert into core.accounts (kind, role, full_name, phone_e164, phone_verified_at) values ('customer', 'individual', 'Client Contact', '+21620555001', now()) returning id`,
      )
    ).rows[0].id as string;
    const addr = (
      await q(
        `insert into core.addresses (owner_account_id, line) values ($1, 'Rue Test') returning id`,
        [owner],
      )
    ).rows[0].id;
    const rec = (
      await q(
        `insert into core.recipients (owner_account_id, name, phone_e164, address_id) values ($1, 'Dest Test', '+21620555002', $2) returning id`,
        [owner, addr],
      )
    ).rows[0].id;
    await q(
      `insert into core.orders (tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes, pickup_address_id, recipient_id)
       values ('FG-CNTC-0001', $1, $1, 'standard', 'cashPickup', 'sender', 5000, $2, $3)`,
      [owner, addr, rec],
    );
    const res = await send(
      multipartForm(fields(await solved(), { tracking_code: "FG-CNTC-0001" })),
    );
    expect(res.statusCode).toBe(201);
    const ref = res.json().reference as string;
    expect(
      (await q("select order_id is not null as linked from core.tickets where ref = $1", [ref]))
        .rows[0].linked,
    ).toBe(true);

    const from = (
      await q(
        "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
        [owner],
      )
    ).rows[0].v;
    const cookie = await new SessionStore(redis).create(owner, false, from);
    const as = (method: "GET" | "POST", url: string, payload?: object) =>
      app.inject({
        method,
        url,
        remoteAddress: ip,
        payload,
        headers: {
          cookie: `session=${cookie}`,
          origin: ORIGIN,
          ...(method === "POST" ? { "idempotency-key": randomUUID() } : {}),
        },
      }) as unknown as Promise<Res>;
    const list = await as("GET", "/v1/tickets");
    expect([list.statusCode, list.json()]).toEqual([200, { items: [], next_cursor: null }]);
    expect((await as("GET", `/v1/tickets/${ref}`)).statusCode).toBe(404);
    expect(
      (await as("POST", `/v1/tickets/${ref}/messages`, { message: "C'est moi." })).statusCode,
    ).toBe(404);
    expect((await as("POST", `/v1/tickets/${ref}/reopen`)).statusCode).toBe(404);
    expect(
      await count(
        "core.ticket_messages where ticket_id = (select id from core.tickets where ref = '" +
          ref +
          "')",
      ),
    ).toBe(1);
  });

  it("a signed-in person sends the form from the site (CSRF lets the multipart form through from an allowed origin only)", async () => {
    const res = await send(multipartForm(fields(await solved())), {
      headers: { cookie: "session=whatever", origin: ORIGIN },
    });
    expect(res.statusCode).toBe(201);
    const foreign = await send(multipartForm(fields(await solved())), {
      headers: { cookie: "session=whatever", origin: "https://evil.example" },
    });
    expect(foreign.statusCode).toBe(403);
  });
});

describe("#497: the ceiling of the contact form's files of the last 24 hours", () => {
  const usage = async () =>
    Number(
      (
        await q("select o_bytes from core.public_upload_usage($1) where o_area = 'contact'", [
          new Date(clock.now).toISOString(),
        ])
      ).rows[0].o_bytes,
    );

  it("FE-06 #497: one byte over is 503 `storageFull`, nothing stored, the captcha answer works again; a form with no file passes", async () => {
    const used = await usage();
    ceilings.contact = used + 999;
    const answer = await solved();
    await refusedWithNothingStored(() => send(multipartForm(fields(answer), [jpeg(1000)])), 503, {
      name: "file",
      reason: "storageFull",
    });
    expect((await send(multipartForm(fields(answer)))).statusCode).toBe(201);
    ceilings.contact = 0;
    expect((await send(multipartForm(fields(await solved())))).statusCode).toBe(201);
    ceilings.contact = used + 1000;
    ceilings.driverApplications = 0;
    ceilings.claimUploads = 0;
    expect((await send(multipartForm(fields(await solved()), [jpeg(1000)]))).statusCode).toBe(201);
  });

  it("FE-06 #497: a file received more than 24 hours ago no longer counts", async () => {
    expect((await send(multipartForm(fields(await solved()), [jpeg(1000)]))).statusCode).toBe(201);
    expect(await usage()).toBeGreaterThanOrEqual(1000);
    clock.now += 25 * 3_600_000;
    expect(await usage()).toBe(0);
    ceilings.contact = 1000;
    expect((await send(multipartForm(fields(await solved()), [jpeg(1000)]))).statusCode).toBe(201);
  });
});

describe("FE-06 R904: the receipt of a contact request, from the form to the e-mail", () => {
  class CaptureEmail extends EmailSender {
    sent: Email[] = [];
    override async send(email: Email): Promise<void> {
      this.sent.push(email);
    }
  }
  let workerDb: Db;
  beforeAll(() => {
    workerDb = new Db(testDb.url("fastgo_worker"), 2);
  });
  afterAll(async () => workerDb?.close());
  beforeEach(async () => {
    await q("delete from core.outbox where topic = 'email.contactReceipt'");
  });
  const queued = async () =>
    (
      await q(
        "select payload, processed_at from core.outbox where topic = 'email.contactReceipt' order by created_at",
      )
    ).rows;
  const pass = async (at?: number) => {
    const sender = new CaptureEmail();
    await runContactReceipts(workerDb, sender, at === undefined ? undefined : () => new Date(at));
    return sender.sent;
  };
  const address = () => `fictif-${randomUUID()}@example.test`;
  const post = async (email: string, over: Record<string, string> = {}, key?: string) =>
    send(multipartForm(fields(await solved(), { email, ...over })), { key });

  it("R202: one request queues one row with the ticket id only; a replay adds none and answers the same body", async () => {
    const to = address();
    const form = multipartForm(fields(await solved(), { email: to }));
    const key = randomUUID();
    const a = await send(form, { key });
    const b = await send(form, { key });
    expect(a.json()).toMatchObject({ receipt_email: true });
    expect(b.json()).toEqual(a.json());
    const id = (await q("select id from core.tickets where ref = $1", [a.json().reference])).rows[0]
      .id;
    expect((await queued()).map((r) => r.payload)).toEqual([{ ticket_id: id }]);
  });

  it.each([
    ["ar", { locale: "ar" }, "تم تسجيل طلبك"],
    ["en", { locale: "en" }, "your request"],
    ["fr", { locale: "fr" }, "votre demande"],
    ["fr", {}, "votre demande"],
  ] as [string, Record<string, string>, string][])(
    "R904: the worker sends one e-mail in %s (form fields %j), with the reference, once",
    async (lang, over, words) => {
      const to = address();
      const res = await post(to, over);
      const sent = await pass();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ to, lang, kind: "receipt" });
      expect(sent[0]!.subject).toContain(words);
      expect(sent[0]!.text).toContain(res.json().reference);
      // nothing the person typed
      for (const typed of ["Salma Test", "+21620111222", "Mon colis"])
        expect(sent[0]!.subject + sent[0]!.text).not.toContain(typed);
      expect((await queued())[0]).toMatchObject({ payload: {} });
      expect(await pass()).toEqual([]);
    },
  );

  it("a refused form (400, 422, a failed insert) queues none", async () => {
    const to = address();
    expect((await post(to, { locale: "de" })).statusCode).toBe(400);
    expect((await post(to, { message: "   " })).statusCode).toBe(400);
    expect((await post(to, { tracking_code: "FG-1" })).statusCode).toBe(422);
    // the outbox row is written in the ticket's transaction: a failure on the last insert takes both back
    await q(
      "alter table core.outbox add constraint test_refuse check (topic <> 'email.contactReceipt')",
    );
    const tickets = await count("core.tickets");
    try {
      expect((await post(to)).statusCode).toBe(500);
    } finally {
      await q("alter table core.outbox drop constraint test_refuse");
    }
    expect(await count("core.tickets")).toBe(tickets);
    expect(await queued()).toEqual([]);
    expect(await pass()).toEqual([]);
  });

  it("the 4th request to one address in 24 h opens its ticket with no e-mail; the case of the address does not count", async () => {
    const to = address();
    const tickets = await count("core.tickets");
    const answers = [];
    for (const typed of [to, to.toUpperCase(), to, to.toUpperCase()])
      answers.push(await post(typed));
    expect(answers.map((r) => [r.statusCode, r.json().receipt_email])).toEqual([
      [201, true],
      [201, true],
      [201, true],
      [201, false],
    ]);
    expect(await count("core.tickets")).toBe(tickets + 4);
    expect(await pass()).toHaveLength(3);
    const keys = await redis.keys("rl:contact-receipt:*");
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.join()).not.toContain("fictif");
  });

  it("RV-22: sends refused by a store that is down do not use up the receipts of the address", async () => {
    const to = address();
    const file = { filename: "a.jpg", type: "image/jpeg", bytes: SAMPLES["image/jpeg"] };
    const withFile = async () => send(multipartForm(fields(await solved(), { email: to }), [file]));
    store.target = down;
    try {
      for (let i = 0; i < 3; i += 1) expect((await withFile()).statusCode).toBe(503);
    } finally {
      store.target = real;
    }
    const res = await withFile();
    expect([res.statusCode, res.json().receipt_email]).toEqual([201, true]);
    expect(await queued()).toHaveLength(1);
  });

  it("a receipt still waiting after 24 hours is dropped, one of 23 hours leaves", async () => {
    await post(address());
    const HOUR = 3_600_000;
    expect(await pass(clock.now + 25 * HOUR)).toEqual([]);
    expect(await queued()).toEqual([{ payload: {}, processed_at: expect.any(Date) }]);
    await post(address());
    expect(await pass(clock.now + 23 * HOUR)).toHaveLength(1);
  });
});

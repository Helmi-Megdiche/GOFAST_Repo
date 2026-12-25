import { randomUUID } from "node:crypto";
import { MAX_ATTACHMENT_BYTES } from "@fastgo/domain";
import { Body, Controller, Post } from "@nestjs/common";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { MemoryFileStore } from "../files/file-store.ts";
import { SAMPLES } from "../files/samples.ts";
import { Operation } from "../http/operation.ts";
import { type Actor, SessionResolver } from "../http/session.ts";
import { FakeCaptcha } from "./captcha.ts";
import { ContactController } from "./contact.controller.ts";
import { type ContactRow, ContactService } from "./contact.service.ts";
import { fileOf, multipartForm } from "./multipart-form.ts";

// GH-27 FE-06 over HTTP with the real guard, parser, idempotency interceptor and CSRF guard; the database, the store and the captcha
// are fakes (the real ones are in src/int/contact.int.test.ts).

const ORIGIN = "https://gofast.example";
const files = new MemoryFileStore();
const captcha = new FakeCaptcha();
const rows: ContactRow[] = [];
let n = 0;

@Controller("v1")
class QuoteStub {
  @Post("quotes")
  @Operation("createQuote")
  quote(@Body() body: unknown) {
    return body;
  }
}
class OneSession extends SessionResolver {
  // GH-205 DA1: the resolver takes the cookies and an optional bearer.
  override async resolve({
    cookies: c,
  }: {
    cookies: Record<string, string | undefined>;
  }): Promise<Actor | null> {
    return c.session ? { accountId: "a", userId: "a", role: "individual" } : null;
  }
}

let app: NestFastifyApplication;
beforeAll(async () => {
  const service = new ContactService({
    port: {
      async create(row) {
        rows.push(row);
        n += 1;
        return {
          ref: `T-${String(n).padStart(4, "0")}`,
          receivedAt: new Date("2026-12-13T10:00:00Z"),
        };
      },
    },
    files,
    captcha,
    ceiling: { check: async () => undefined },
    limiter: { hit: async () => ({ allowed: true, retryAfterMs: 0 }), undo: async () => undefined },
    mac: (s, v) => `${s}:${v}`,
  });
  app = await createApp(
    { trustProxy: false },
    {
      controllers: [ContactController, QuoteStub],
      providers: [{ provide: ContactService, useValue: service }],
      sessions: new OneSession(),
      csrf: { cookieName: "session", allowedOrigins: [ORIGIN] },
    },
  );
});
afterAll(async () => {
  await app?.close();
});
beforeEach(() => {
  files.objects.clear();
  rows.length = 0;
});

let seq = 0;
const fields = (over: Record<string, string | string[]> = {}) => ({
  type: "claim",
  name: "Salma Test",
  phone: "+21620111222",
  email: "salma@example.tn",
  message: "Mon colis est abîmé.",
  altcha: `ok-${(seq += 1)}`,
  ...over,
});
type Res = { statusCode: number; json: () => any }; // eslint-disable-line @typescript-eslint/no-explicit-any
const send = (
  form: { payload: Buffer; headers: Record<string, string> },
  headers: Record<string, string> = {},
  key: string = randomUUID(),
): Promise<Res> =>
  app.inject({
    method: "POST",
    url: "/v1/contact-requests",
    payload: form.payload,
    headers: { ...form.headers, "idempotency-key": key, ...headers },
  }) as unknown as Promise<Res>;
const jpeg = (size: number, filename = "photo.jpg") => ({
  filename,
  type: "image/jpeg",
  bytes: fileOf(SAMPLES["image/jpeg"], size),
});
const nothingStored = () => {
  expect(rows).toEqual([]);
  expect(files.objects.size).toBe(0);
};

describe("GH-27 FE-06: POST /v1/contact-requests (multipart)", () => {
  it("201 with the reference; exactly 5 MB passes and is stored whole", async () => {
    const res = await send(multipartForm(fields(), [jpeg(MAX_ATTACHMENT_BYTES)]));
    expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
    expect(res.json()).toEqual({
      reference: "T-0001",
      received_at: "2026-12-13T10:00:00.000Z",
      receipt_email: true,
    });
    expect(rows[0]?.file?.size).toBe(MAX_ATTACHMENT_BYTES);
    expect([...files.objects.values()][0]?.bytes.length).toBe(MAX_ATTACHMENT_BYTES);
  });

  it("S5: a form sent with no file chosen (an empty file part, as a browser writes it) is 201 with no file", async () => {
    const form = multipartForm(fields(), [
      { filename: "", type: "application/octet-stream", bytes: Buffer.alloc(0) },
    ]);
    expect(form.payload.toString()).toContain('filename=""');
    const res = await send(form);
    expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.file).toBeNull();
    expect(files.objects.size).toBe(0);
  });

  it("5 MB + 1 byte: 400 file tooLarge from the parser, nothing stored", async () => {
    const res = await send(multipartForm(fields(), [jpeg(MAX_ATTACHMENT_BYTES + 1)]));
    expect([res.statusCode, res.json().error.fields]).toEqual([
      400,
      [{ name: "file", reason: "tooLarge" }],
    ]);
    nothingStored();
  });

  it("text named .jpg and declared image/jpeg: 400 file badType (the first bytes decide)", async () => {
    const res = await send(
      multipartForm(fields(), [
        { filename: "photo.jpg", type: "image/jpeg", bytes: Buffer.from("not a jpeg") },
      ]),
    );
    expect([res.statusCode, res.json().error.fields]).toEqual([
      400,
      [{ name: "file", reason: "badType" }],
    ]);
    nothingStored();
  });

  it("a real PNG declared as application/octet-stream and named .txt is accepted as PNG", async () => {
    const res = await send(
      multipartForm(fields(), [
        { filename: "x.txt", type: "application/octet-stream", bytes: SAMPLES["image/png"] },
      ]),
    );
    expect(res.statusCode).toBe(201);
    expect(rows[0]?.file?.mimeType).toBe("image/png");
  });

  it.each([
    [
      "a second file",
      multipartForm(fields(), [jpeg(100), jpeg(100, "b.jpg")]),
      { name: "file", reason: "tooMany" },
    ],
    [
      "a file under another name",
      multipartForm(fields(), [{ ...jpeg(100), name: "photo" }]),
      { name: "photo", reason: "unexpectedFile" },
    ],
    [
      "a field sent twice",
      multipartForm(fields({ name: ["A", "B"] })),
      { name: "name", reason: "duplicate" },
    ],
    [
      "a text field over 16 KiB",
      multipartForm(fields({ message: "x".repeat(16 * 1024 + 1) })),
      { name: "message", reason: "maxLength" },
    ],
    [
      "`file` sent as text",
      multipartForm(fields({ file: "abc" })),
      { name: "file", reason: "type" },
    ],
    [
      "a missing captcha answer",
      multipartForm(fields({ altcha: [] })),
      { name: "altcha", reason: "required" },
    ],
    [
      "an unknown field",
      multipartForm(fields({ extra: "1" })),
      { name: "extra", reason: "additionalProperties" },
    ],
    [
      "a phone that is not E.164",
      multipartForm(fields({ phone: "20111222" })),
      { name: "phone", reason: "pattern" },
    ],
    ["an unknown type", multipartForm(fields({ type: "spam" })), { name: "type", reason: "enum" }],
  ])("400 for %s, nothing stored", async (_n, form, field) => {
    const res = await send(form);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.fields).toContainEqual(field);
    nothingStored();
  });

  it("400 (and not 422) when the form is wrong and the captcha too: the shape comes first", async () => {
    const res = await send(multipartForm(fields({ name: " ", altcha: "bad" })));
    expect([res.statusCode, res.json().error.fields]).toEqual([
      400,
      [{ name: "name", reason: "minLength" }],
    ]);
  });

  it("a JSON body is refused on the multipart route (the file rules would be skipped)", async () => {
    const res = (await app.inject({
      method: "POST",
      url: "/v1/contact-requests",
      payload: fields(),
      headers: { "idempotency-key": randomUUID() },
    })) as unknown as Res;
    expect([res.statusCode, res.json().error.fields]).toEqual([
      400,
      [{ name: "body", reason: "invalidBody" }],
    ]);
    nothingStored();
  });

  it("a multipart body is refused on a JSON route", async () => {
    const form = multipartForm({ a: "1" });
    const res = (await app.inject({
      method: "POST",
      url: "/v1/quotes",
      payload: form.payload,
      headers: form.headers,
    })) as unknown as Res;
    expect([res.statusCode, res.json().error.code]).toEqual([400, "VALIDATION_FAILED"]);
  });

  it("R202: the same key and the same form answer the first 201 again, with one ticket", async () => {
    const key = randomUUID();
    const form = multipartForm(fields(), [jpeg(1000)]);
    const a = await send(form, {}, key);
    const b = await send(form, {}, key);
    expect([a.statusCode, b.statusCode]).toEqual([201, 201]);
    expect(b.json()).toEqual(a.json());
    expect(rows).toHaveLength(1);
    expect(files.objects.size).toBe(1);
  });

  it("R202: the same key with another file (same fields) is 409 KEY_REUSED", async () => {
    const key = randomUUID();
    const f = fields();
    expect((await send(multipartForm(f, [jpeg(1000)]), {}, key)).statusCode).toBe(201);
    const other = await send(multipartForm(f, [jpeg(1001)]), {}, key);
    expect([other.statusCode, other.json().error.code]).toEqual([409, "KEY_REUSED"]);
    expect(rows).toHaveLength(1);
  });

  it("the Idempotency-Key is required", async () => {
    const form = multipartForm(fields());
    const res = (await app.inject({
      method: "POST",
      url: "/v1/contact-requests",
      payload: form.payload,
      headers: form.headers,
    })) as unknown as Res;
    expect([res.statusCode, res.json().error.fields]).toEqual([
      400,
      [{ name: "Idempotency-Key", reason: "required" }],
    ]);
  });

  it("CSRF: a signed-in person may send it from the site, never from another origin", async () => {
    const ok = await send(multipartForm(fields()), { cookie: "session=x", origin: ORIGIN });
    expect(ok.statusCode).toBe(201);
    const foreign = await send(multipartForm(fields()), {
      cookie: "session=x",
      origin: "https://evil.example",
    });
    expect([foreign.statusCode, foreign.json().error.code]).toEqual([403, "ACCESS_DENIED"]);
  });

  it("GET /v1/captcha-challenges answers a challenge that is never cached", async () => {
    const res = (await app.inject({
      method: "GET",
      url: "/v1/captcha-challenges",
    })) as unknown as Res & {
      headers: Record<string, string>;
    };
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.json()).toMatchObject({ algorithm: "SHA-256" });
  });
});

import { describe, expect, it, vi } from "vitest";
import type { components, ErrorBody, ErrorCode } from "@fastgo/contract";
import { createApiClient } from "./client";
import { CONTACT_TIMEOUT_MS, contactClient, createApiContact } from "./contact";
import { contactFormSchema } from "../forms/schemas";
import type { ContactSubmission } from "../data/ports";

/**
 * FE-06 (GH-33): the contact form on POST /v1/contact-requests. Fake fetch, no network. Every
 * answer the contract lists for the route has a case (201, 400, 409, 422, 429, 500, 503) plus the
 * Caddy 413 that the contract does not list (review of #27, M1). Values are distinct so a swapped
 * field fails. Bodies are typed on the contract: a field or a code that is not in it does not compile.
 */

type Created = components["schemas"]["ContactRequestCreated"];
type Field = components["schemas"]["FieldError"];

const json = (status: number, data: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
const err = (code: ErrorCode, fields: Field[] = []): ErrorBody => ({
  error: { code, message: "x", fields, trace_id: "tr-9" },
});
const CREATED: Created = {
  reference: "T-0042",
  received_at: "2026-12-14T09:30:00Z",
  receipt_email: true,
};

const PDF = [0x25, 0x50, 0x44, 0x46, 0x2d];
const input = (over: Partial<ContactSubmission> = {}): ContactSubmission => ({
  type: "quote",
  name: "  Amel Test ",
  phone: "+216 98 000 001",
  email: "amel@example.test",
  trackingCode: "fg-7k4m-2qxp",
  message: "Bonjour, un devis.",
  attachment: null,
  captcha: "cGF5bG9hZA==",
  locale: "fr",
  ...over,
});

type Seen = {
  method: string;
  path: string;
  key: string | null;
  contentType: string | null;
  form: FormData;
};

function setup(respond: (seen: Seen) => Promise<Response> | Response) {
  const calls: Seen[] = [];
  const fetchImpl = vi.fn(async (request: Request) => {
    const seen: Seen = {
      method: request.method,
      path: new URL(request.url).pathname,
      key: request.headers.get("idempotency-key"),
      contentType: request.headers.get("content-type"),
      form: await request.formData(),
    };
    calls.push(seen);
    return respond(seen);
  });
  const port = createApiContact(createApiClient({ fetch: fetchImpl, baseUrl: "http://web.test" }));
  return { port, calls };
}

describe("FE-06 contact on the api: the request", () => {
  it("sends multipart with every text field once, the key, and no file part when none is chosen", async () => {
    const { port, calls } = setup(() => json(201, CREATED));
    const result = await port.submit(input(), "key-1");
    expect(result).toEqual({
      status: "created",
      ticketId: "T-0042",
      receivedAtUtc: "2026-12-14T09:30:00Z",
      receiptEmail: true,
    });
    const [call] = calls;
    expect(call).toMatchObject({ method: "POST", path: "/v1/contact-requests", key: "key-1" });
    expect(call?.contentType).toMatch(/^multipart\/form-data; boundary=/);
    const form = call!.form;
    // Field by field: the api's names, the values as typed (the server trims and uppercases).
    expect([...form.keys()].sort()).toEqual(
      ["altcha", "email", "locale", "message", "name", "phone", "tracking_code", "type"].sort(),
    );
    expect(Object.fromEntries([...form.entries()] as [string, string][])).toEqual({
      type: "quote",
      name: "  Amel Test ",
      phone: "+21698000001",
      email: "amel@example.test",
      tracking_code: "fg-7k4m-2qxp",
      message: "Bonjour, un devis.",
      altcha: "cGF5bG9hZA==",
      locale: "fr",
    });
    expect(form.has("file")).toBe(false);
  });

  it("R904: sends the page's language", async () => {
    const { port, calls } = setup(() => json(201, CREATED));
    await port.submit(input({ locale: "ar" }), "key-1");
    expect(calls[0]!.form.get("locale")).toBe("ar");
  });

  it("FE-06: receiptEmail follows receipt_email, and is false when it is absent", async () => {
    for (const [body, expected] of [
      [{ ...CREATED, receipt_email: false }, false],
      [{ reference: "T-0042", received_at: "2026-12-14T09:30:00Z" }, false],
    ] as const) {
      const { port } = setup(() => json(201, body));
      expect(await port.submit(input(), "key-1")).toMatchObject({ receiptEmail: expected });
    }
  });

  it("leaves tracking_code out when it is empty", async () => {
    const { port, calls } = setup(() => json(201, CREATED));
    await port.submit(input({ trackingCode: "   " }), "key-1");
    expect(calls[0]!.form.has("tracking_code")).toBe(false);
  });

  it("sends a file name the proxy's firewall takes (CRS 920120)", async () => {
    const { port, calls } = setup(() => json(201, CREATED));
    const file = new File([new Uint8Array(PDF)], "devis d'été;a=1.pdf", {
      type: "application/pdf",
    });
    await port.submit(input({ attachment: file }), "key-1");
    expect((calls[0]!.form.get("file") as File).name).toBe("devis d’été_a_1.pdf");
  });

  it("sends the chosen file as one part named file, with its bytes", async () => {
    const { port, calls } = setup(() => json(201, CREATED));
    const file = new File([new Uint8Array(PDF)], "devis.pdf", { type: "application/pdf" });
    await port.submit(input({ attachment: file }), "key-1");
    const part = calls[0]!.form.getAll("file");
    expect(part).toHaveLength(1);
    const sent = part[0] as File;
    expect(sent.name).toBe("devis.pdf");
    expect([...new Uint8Array(await sent.arrayBuffer())]).toEqual(PDF);
  });
});

describe("FE-06 contact on the api: every answer", () => {
  const answer = async (
    response: Response | Promise<Response>,
    over?: Partial<ContactSubmission>,
  ) => setup(() => response).port.submit(input(over), "key-1");

  it("400 maps each field to its own message code and names the ones it cannot", async () => {
    const fields: Field[] = [
      { name: "name", reason: "minLength" },
      { name: "phone", reason: "pattern" },
      { name: "email", reason: "format" },
      { name: "message", reason: "required" },
      { name: "file", reason: "tooLarge" },
    ];
    expect(await answer(json(400, err("VALIDATION_FAILED", fields)))).toEqual({
      status: "invalid",
      fields: {
        name: "required",
        phone: "phoneInvalid",
        email: "emailInvalid",
        message: "required",
        attachment: "attachmentTooLarge",
      },
      other: false,
    });
    expect(
      await answer(json(400, err("VALIDATION_FAILED", [{ name: "file", reason: "badType" }]))),
    ).toEqual({ status: "invalid", fields: { attachment: "attachmentBadType" }, other: false });
    expect(
      await answer(json(400, err("VALIDATION_FAILED", [{ name: "file", reason: "pdfRefused" }]))),
    ).toEqual({ status: "invalid", fields: { attachment: "pdfRefused" }, other: false });
    // S2: the caps have their own words on their fields
    expect(
      await answer(
        json(
          400,
          err("VALIDATION_FAILED", [
            { name: "name", reason: "maxLength" },
            { name: "message", reason: "maxLength" },
          ]),
        ),
      ),
    ).toEqual({
      status: "invalid",
      fields: { name: "nameTooLong", message: "messageTooLong" },
      other: false,
    });
    // invalid, a second file, the body itself: no field message, the form says so
    for (const field of [
      { name: "message", reason: "invalid" },
      { name: "file", reason: "tooMany" },
      { name: "body", reason: "invalidBody" },
      { name: "altcha", reason: "required" },
    ]) {
      const result = await answer(json(400, err("VALIDATION_FAILED", [field])));
      expect(result, field.name).toMatchObject({ status: "invalid", other: true });
    }
    expect(await answer(json(400, err("VALIDATION_FAILED")))).toEqual({
      status: "invalid",
      fields: {},
      other: true,
    });
  });

  it("413 (Caddy, not JSON) is a file that is too large", async () => {
    const plain = new Response("Request Entity Too Large", { status: 413 });
    expect(await answer(plain)).toEqual({
      status: "invalid",
      fields: { attachment: "attachmentTooLarge" },
      other: false,
    });
  });

  it("422 captcha failed asks for a new challenge; 422 trackingInvalid is on the tracking field", async () => {
    expect(
      await answer(json(422, err("RULE_REFUSED", [{ name: "captcha", reason: "failed" }]))),
    ).toEqual({ status: "captchaFailed" });
    expect(
      await answer(
        json(422, err("RULE_REFUSED", [{ name: "tracking_code", reason: "trackingInvalid" }])),
      ),
    ).toEqual({ status: "invalid", fields: { trackingCode: "trackingInvalid" }, other: false });
    expect(await answer(json(422, err("RULE_REFUSED")))).toMatchObject({
      status: "invalid",
      other: true,
    });
  });

  it("429 carries Retry-After; a missing or unreadable header is null", async () => {
    expect(await answer(json(429, err("TOO_MANY_ATTEMPTS"), { "retry-after": "90" }))).toEqual({
      status: "wait",
      retryAfterSeconds: 90,
    });
    expect(await answer(json(429, err("TOO_MANY_ATTEMPTS")))).toEqual({
      status: "wait",
      retryAfterSeconds: null,
    });
    expect(await answer(json(429, err("TOO_MANY_ATTEMPTS"), { "retry-after": "soon" }))).toEqual({
      status: "wait",
      retryAfterSeconds: null,
    });
  });

  it("409 KEY_REUSED asks the caller for a new key", async () => {
    expect(await answer(json(409, err("KEY_REUSED")))).toEqual({ status: "keyReused" });
  });

  it("503, 500 and a lost answer are unavailable (nothing is known to have changed)", async () => {
    expect(await answer(json(503, err("PROVIDER_UNAVAILABLE")))).toEqual({ status: "unavailable" });
    expect(await answer(json(500, err("INTERNAL_ERROR")))).toEqual({ status: "unavailable" });
    expect(await answer(new Response("bad gateway", { status: 502 }))).toEqual({
      status: "unavailable",
    });
    const cut = createApiContact(
      createApiClient({
        baseUrl: "http://web.test",
        fetch: async () => {
          throw new TypeError("network");
        },
      }),
    );
    expect(await cut.submit(input(), "key-1")).toEqual({ status: "unavailable" });
  });

  it("a 201 without a reference is not a success", async () => {
    expect(await answer(json(201, {}))).toEqual({ status: "unavailable" });
  });
});

describe("FE-06 contact on the api: the key", () => {
  it("a retry sends the same key and the same bytes; a second form with a new key sends the new one", async () => {
    const { port, calls } = setup(() => json(201, CREATED));
    await port.submit(input(), "key-1");
    await port.submit(input(), "key-1");
    await port.submit(input(), "key-2");
    expect(calls.map((c) => c.key)).toEqual(["key-1", "key-1", "key-2"]);
    expect(calls[0]!.form.get("message")).toBe(calls[1]!.form.get("message"));
  });
});

describe("FE-06 contact on the api: the phone (B1)", () => {
  it("sends E.164 whatever the person typed, and every phone the form accepts normalizes", async () => {
    for (const typed of [
      "20 123 456",
      "20123456",
      "0021620123456",
      "+216 20 123 456",
      "+216-20-123-456",
    ]) {
      const { port, calls } = setup(() => json(201, CREATED));
      await port.submit(input({ phone: typed }), "key-1");
      expect(calls[0]!.form.get("phone"), typed).toBe("+21620123456");
      const form = contactFormSchema.safeParse({
        ...input(),
        phone: typed,
        captchaToken: "x",
        attachment: null,
      });
      expect(form.success, typed).toBe(true);
    }
  });

  it("a phone that cannot be normalized is not sent: it is a phone error", async () => {
    const { port, calls } = setup(() => json(201, CREATED));
    const result = await port.submit(input({ phone: "12345" }), "key-1");
    expect(result).toEqual({ status: "invalid", fields: { phone: "phoneInvalid" }, other: false });
    expect(calls).toHaveLength(0);
  });
});

describe("FE-06 contact on the api: the form caps (S2)", () => {
  const values = (over: Record<string, unknown>) => ({
    type: "question",
    name: "Amel Test",
    phone: "20123456",
    email: "amel@example.test",
    trackingCode: "",
    message: "Bonjour",
    attachment: null,
    captchaToken: "x",
    ...over,
  });
  const messageOf = (r: ReturnType<typeof contactFormSchema.safeParse>) =>
    r.success ? null : r.error.issues[0]?.message;
  it("counts code points, on the trimmed text, like the api", () => {
    expect(contactFormSchema.safeParse(values({ name: "x".repeat(100) })).success).toBe(true);
    expect(messageOf(contactFormSchema.safeParse(values({ name: "x".repeat(101) })))).toBe(
      "nameTooLong",
    );
    expect(
      contactFormSchema.safeParse(values({ message: `  ${"😀".repeat(2000)} ` })).success,
    ).toBe(true);
    expect(messageOf(contactFormSchema.safeParse(values({ message: "😀".repeat(2001) })))).toBe(
      "messageTooLong",
    );
  });
});

describe("FE-06 contact on the api: the timeout (B2)", () => {
  it("is longer than the api's 60 s multipart read deadline, with a margin", () => {
    expect(CONTACT_TIMEOUT_MS).toBeGreaterThanOrEqual(60_000 + 15_000);
  });

  it("an answer that comes after 15 s (a 5 MB upload on a slow link) is still a ticket", async () => {
    vi.useFakeTimers();
    try {
      const client = contactClient({
        baseUrl: "http://web.test",
        fetch: async () => {
          await new Promise((resolve) => setTimeout(resolve, 15_000));
          return json(201, CREATED);
        },
      });
      const pending = createApiContact(client).submit(input(), "key-1");
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await pending).toMatchObject({ status: "created" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("FE-06 contact on the api: a cut body and a full store (GH-503)", () => {
  const headers = { "content-type": "application/json" };
  const submit = (response: Response) => setup(() => response).port.submit(input(), "key-1");

  it("a 201 cut after its headers is unavailable and does not throw", async () => {
    const body = new ReadableStream({
      pull(controller) {
        controller.error(new TypeError("terminated"));
      },
    });
    expect(await submit(new Response(body, { status: 201, headers }))).toEqual({
      status: "unavailable",
    });
  });

  it("a 201 whose body is not JSON is unavailable", async () => {
    expect(await submit(new Response("<html>", { status: 201, headers }))).toEqual({
      status: "unavailable",
    });
  });

  it("503 storageFull is said on the attachment", async () => {
    const fields: Field[] = [{ name: "file", reason: "storageFull" }];
    expect(await submit(json(503, err("PROVIDER_UNAVAILABLE", fields)))).toEqual({
      status: "invalid",
      fields: { attachment: "attachmentStorageFull" },
      other: false,
    });
  });

  it("any other 503 stays unavailable", async () => {
    expect(await submit(json(503, err("PROVIDER_UNAVAILABLE")))).toEqual({ status: "unavailable" });
    const other: Field[] = [{ name: "file", reason: "scanDown" }];
    expect(await submit(json(503, err("PROVIDER_UNAVAILABLE", other)))).toEqual({
      status: "unavailable",
    });
  });
});

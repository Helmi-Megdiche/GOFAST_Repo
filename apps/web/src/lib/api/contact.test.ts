import { describe, expect, it, vi } from "vitest";
import type { components, ErrorBody, ErrorCode } from "@fastgo/contract";
import { createApiClient } from "./client";
import { createApiContact } from "./contact";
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
const CREATED: Created = { reference: "T-0042", received_at: "2026-12-14T09:30:00Z" };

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
    });
    const [call] = calls;
    expect(call).toMatchObject({ method: "POST", path: "/v1/contact-requests", key: "key-1" });
    expect(call?.contentType).toMatch(/^multipart\/form-data; boundary=/);
    const form = call!.form;
    // Field by field: the api's names, the values as typed (the server trims and uppercases).
    expect([...form.keys()].sort()).toEqual(
      ["altcha", "email", "message", "name", "phone", "tracking_code", "type"].sort(),
    );
    expect(Object.fromEntries([...form.entries()] as [string, string][])).toEqual({
      type: "quote",
      name: "  Amel Test ",
      phone: "+216 98 000 001",
      email: "amel@example.test",
      tracking_code: "fg-7k4m-2qxp",
      message: "Bonjour, un devis.",
      altcha: "cGF5bG9hZA==",
    });
    expect(form.has("file")).toBe(false);
  });

  it("leaves tracking_code out when it is empty", async () => {
    const { port, calls } = setup(() => json(201, CREATED));
    await port.submit(input({ trackingCode: "   " }), "key-1");
    expect(calls[0]!.form.has("tracking_code")).toBe(false);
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
    // maxLength, invalid, a second file, the body itself: no field message, the form says so
    for (const field of [
      { name: "name", reason: "maxLength" },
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

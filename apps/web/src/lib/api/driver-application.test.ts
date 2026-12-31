import { describe, expect, it, vi } from "vitest";
import type { components, ErrorBody, ErrorCode } from "@fastgo/contract";
import { createApiClient, UPLOAD_TIMEOUT_MS } from "./client";
import { createApiDriverApplication, driverClient } from "./driver-application";
import { DRIVER_DOCUMENTS, DRIVER_VEHICLES } from "../data/driver";

/**
 * FE-05 BO-11 (#62): the driver application on its three routes. Fake fetch, no network. Bodies are
 * typed on the contract.
 */
type Field = components["schemas"]["FieldError"];

const json = (status: number, data: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
const err = (code: ErrorCode, fields: Field[] = []): ErrorBody => ({
  error: { code, message: "x", fields, trace_id: "tr-9" },
});
const refused = (name: string, reason: string) =>
  json(422, err("RULE_REFUSED", [{ name, reason }]));

function port(answer: () => Response | Promise<Response>) {
  const requests: Request[] = [];
  const fetch = vi.fn(async (input: Request | string | URL, init?: RequestInit) => {
    requests.push(new Request(input, init));
    return answer();
  });
  const client = createApiClient({ baseUrl: "http://x", fetch: fetch as typeof globalThis.fetch });
  return { port: createApiDriverApplication(client), requests };
}
const cut = () => {
  throw new TypeError("fetch failed");
};
const pdf = (name = "doc.pdf") => new File(["%PDF-"], name, { type: "application/pdf" });
const APPLICATION = {
  token: "tok",
  fullName: "Amel Test",
  phone: "98 000 001",
  vehicle: "car",
} as const;

describe("start", () => {
  it("sends the solved captcha and gives the token", async () => {
    const { port: p, requests } = port(() =>
      json(201, { upload_token: "tok", expires_at: "2026-12-24T09:00:00Z" }),
    );
    expect(await p.start("abc")).toEqual({
      status: "started",
      token: "tok",
      expiresAt: "2026-12-24T09:00:00Z",
    });
    expect(new URL(requests[0]!.url).pathname).toBe("/v1/driver-application-uploads");
    expect(await requests[0]!.json()).toEqual({ altcha: "abc" });
  });
  it.each([
    ["422 captcha", () => refused("captcha", "failed"), { status: "captchaFailed" }],
    [
      "429",
      () => json(429, err("TOO_MANY_ATTEMPTS"), { "retry-after": "120" }),
      { status: "wait", retryAfterSeconds: 120 },
    ],
    ["500", () => json(500, err("INTERNAL_ERROR")), { status: "unavailable" }],
    ["503", () => json(503, err("PROVIDER_UNAVAILABLE")), { status: "unavailable" }],
    ["a cut", cut, { status: "unavailable" }],
  ])("%s", async (_, answer, expected) => {
    expect(await port(answer).port.start("abc")).toEqual(expected);
  });
});

describe("upload", () => {
  it("sends token, kind and one file under a safe name, the kind in the API's words", async () => {
    for (const [code, kind] of [
      ["vehiclePhoto", "vehicle_photo"],
      ["bankDetails", "bank_details"],
      ["cin", "cin"],
    ] as const) {
      const { port: p, requests } = port(() =>
        json(201, { kind, content_type: "application/pdf", size_bytes: 5 }),
      );
      expect(await p.upload("tok", code, pdf("l'attestation;.pdf"))).toEqual({ status: "stored" });
      expect(new URL(requests[0]!.url).pathname).toBe("/v1/driver-application-uploads/documents");
      const form = await requests[0]!.formData();
      expect([...form.keys()]).toEqual(["upload_token", "kind", "file"]);
      expect(form.get("upload_token")).toBe("tok");
      expect(form.get("kind")).toBe(kind);
      expect((form.get("file") as File).name).toBe("l’attestation_.pdf");
    }
    expect(DRIVER_DOCUMENTS).toHaveLength(6);
  });
  it.each([
    [
      "400 tooLarge",
      () => json(400, err("VALIDATION_FAILED", [{ name: "file", reason: "tooLarge" }])),
      { status: "refused", reason: "tooLarge" },
    ],
    [
      "413 from the proxy",
      () => new Response("", { status: 413 }),
      { status: "refused", reason: "tooLarge" },
    ],
    [
      "400 badType",
      () => json(400, err("VALIDATION_FAILED", [{ name: "file", reason: "badType" }])),
      { status: "refused", reason: "badType" },
    ],
    [
      "400 pdfRefused (SEC10)",
      () => json(400, err("VALIDATION_FAILED", [{ name: "file", reason: "pdfRefused" }])),
      { status: "refused", reason: "pdfRefused" },
    ],
    [
      "400 required (empty)",
      () => json(400, err("VALIDATION_FAILED", [{ name: "file", reason: "required" }])),
      { status: "refused", reason: "badType" },
    ],
    ["422 expired", () => refused("upload_token", "expired"), { status: "expired" }],
    ["422 tooManyUploads", () => refused("file", "tooManyUploads"), { status: "tooManyUploads" }],
    ["422 infected", () => refused("file", "infected"), { status: "refused", reason: "infected" }],
    [
      "429",
      () => json(429, err("TOO_MANY_ATTEMPTS"), { "retry-after": "30" }),
      { status: "wait", retryAfterSeconds: 30 },
    ],
    ["503", () => json(503, err("PROVIDER_UNAVAILABLE")), { status: "unavailable" }],
    ["a cut", cut, { status: "unavailable" }],
  ])("%s", async (_, answer, expected) => {
    expect(await port(answer).port.upload("tok", "cin", pdf())).toEqual(expected);
  });
  it("gives an upload the upload timeout", async () => {
    vi.useFakeTimers();
    try {
      const fetch = ((input: Request) =>
        new Promise((_, reject) => {
          input.signal.addEventListener("abort", () => reject(input.signal.reason));
        })) as unknown as typeof globalThis.fetch;
      const p = createApiDriverApplication(driverClient({ baseUrl: "http://x", fetch }));
      let done = false;
      const result = p.upload("tok", "cin", pdf()).then((r) => ((done = true), r));
      await vi.advanceTimersByTimeAsync(UPLOAD_TIMEOUT_MS - 1);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await result).toEqual({ status: "unavailable" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("submit", () => {
  it("sends the token, name, normalised phone and the API's vehicle", async () => {
    const vehicles = {
      scooter: "scooter",
      motorbike: "moto",
      car: "voiture",
      lightVan: "utilitaire_leger",
    };
    for (const vehicle of DRIVER_VEHICLES) {
      const { port: p, requests } = port(() =>
        json(201, { reference: "CL-0042", received_at: "2026-12-23T09:30:00Z" }),
      );
      expect(await p.submit({ ...APPLICATION, vehicle })).toEqual({
        status: "created",
        reference: "CL-0042",
      });
      expect(await requests[0]!.json()).toEqual({
        upload_token: "tok",
        full_name: "Amel Test",
        phone: "+21698000001",
        vehicle: vehicles[vehicle],
      });
    }
  });
  it("sends nothing for a phone it cannot write", async () => {
    const { port: p, requests } = port(() => json(500, {}));
    expect(await p.submit({ ...APPLICATION, phone: "123" })).toEqual({
      status: "invalid",
      fields: { phone: "phoneInvalid" },
    });
    expect(requests).toHaveLength(0);
  });
  it.each([
    [
      "422 missing documents",
      () =>
        json(
          422,
          err("RULE_REFUSED", [
            { name: "documents.vehicle_photo", reason: "missing" },
            { name: "documents.cin", reason: "missing" },
          ]),
        ),
      { status: "missing", documents: ["vehiclePhoto", "cin"] },
    ],
    ["422 expired", () => refused("upload_token", "expired"), { status: "expired" }],
    [
      "400 fields",
      () =>
        json(
          400,
          err("VALIDATION_FAILED", [
            { name: "full_name", reason: "maxLength" },
            { name: "phone", reason: "pattern" },
            { name: "vehicle", reason: "enum" },
          ]),
        ),
      {
        status: "invalid",
        fields: { fullName: "nameTooLong", phone: "phoneInvalid", vehicle: "invalid" },
      },
    ],
    [
      "400 on nothing the form has",
      () => json(400, err("VALIDATION_FAILED", [])),
      { status: "rejected" },
    ],
    ["403", () => new Response("", { status: 403 }), { status: "rejected" }],
    ["429", () => json(429, err("TOO_MANY_ATTEMPTS")), { status: "wait", retryAfterSeconds: null }],
    ["500", () => json(500, err("INTERNAL_ERROR")), { status: "unavailable" }],
    ["502 from the proxy", () => new Response("", { status: 502 }), { status: "unavailable" }],
    ["a cut", cut, { status: "unavailable" }],
  ])("%s", async (_, answer, expected) => {
    expect(await port(answer).port.submit(APPLICATION)).toEqual(expected);
  });
});

// Review of #501: headers arrived, the body did not. The API may have recorded the application.
describe("an answer cut after its headers", () => {
  const broken = (status: number) => () =>
    new Response(
      new ReadableStream({
        start: (controller) => controller.error(new TypeError("terminated")),
      }),
      { status, headers: { "content-type": "application/json" } },
    );
  const notJson = () =>
    new Response("<html>", { status: 201, headers: { "content-type": "application/json" } });
  // As a browser: the body stays open until the request is aborted.
  const stalled = (request: Request) =>
    new Response(
      new ReadableStream({
        start: (controller) =>
          request.signal.addEventListener("abort", () => controller.error(new TypeError("abort"))),
      }),
      { status: 201 },
    );
  const real = (answer: (request: Request) => Response) =>
    createApiDriverApplication(
      driverClient({
        baseUrl: "http://x",
        fetch: async (request) => answer(request as Request),
        timeoutMs: 20,
      }),
    );

  it.each([
    ["201", broken(201)],
    ["422", broken(422)],
    ["a body that is not JSON", notJson],
  ])("is a lost answer: %s", async (_, answer) => {
    const p = real(answer);
    expect(await p.start("abc")).toEqual({ status: "unavailable" });
    expect(await p.upload("tok", "cin", pdf())).toEqual({ status: "unavailable" });
    expect(await p.submit(APPLICATION)).toEqual({ status: "unavailable" });
  });
  it("does not wait for ever for a body that stalls", async () => {
    expect(await real(stalled).submit(APPLICATION)).toEqual({ status: "unavailable" });
  });
});

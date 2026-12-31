import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { Body, Controller, Delete, HttpCode, Param, Patch, Post, Put } from "@nestjs/common";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { OWN_SITE_ONLY } from "../auth/csrf.ts";
import { multipartForm } from "../contact/multipart-form.ts";
import { Operation } from "./operation.ts";
import { type Actor, SessionResolver } from "./session.ts";
import { loadOperations } from "./spec.ts";

const ORIGIN = "https://gofast.example";
let ran: unknown[] = [];

/** Stand-ins bound to real operationIds of the contract. */
@Controller("v1")
class StubController {
  @Post("phone-checks")
  @HttpCode(202)
  @Operation("createPhoneCheck")
  code(@Body() body: unknown) {
    ran.push(body);
    return {};
  }
  @Post("quotes")
  @HttpCode(200)
  @Operation("createQuote")
  quote(@Body() body: unknown) {
    ran.push(body);
    return {};
  }
  @Post("offer-opt-outs/:token")
  @HttpCode(204)
  @Operation("oneClickOfferOptOut")
  optOut(@Param("token") token: string) {
    ran.push(token);
  }
}
class NoSession extends SessionResolver {
  override async resolve(): Promise<Actor | null> {
    return null;
  }
}

let app: NestFastifyApplication;
beforeAll(async () => {
  app = await createApp(
    { trustProxy: false },
    {
      controllers: [StubController],
      sessions: new NoSession(),
      csrf: { cookieName: "session", allowedOrigins: [ORIGIN] },
    },
  );
  await app.listen(0, "127.0.0.1");
});
afterAll(() => app?.close());
beforeEach(() => {
  ran = [];
});

const BODY = { phone: "+21620111222", purpose: "signUp" };
const JSON_TEXT = JSON.stringify(BODY);
const send = async (payload: string | Buffer | undefined, headers: Record<string, string>) => {
  const res = await app.inject({ method: "POST", url: "/v1/phone-checks", payload, headers });
  return { status: res.statusCode, body: res.body ? res.json() : null };
};

describe("SEC1 R102: a body is read as UTF-8 JSON only", () => {
  it.each([
    "application/json",
    "application/json; charset=utf-8",
    'Application/JSON;charset="UTF-8"',
    "application/json; charset=utf8",
  ])("SEC1: %s is read", async (type) => {
    expect((await send(JSON_TEXT, { "content-type": type })).status).toBe(202);
    expect(ran).toEqual([BODY]);
  });

  it.each([
    ["a form", "application/x-www-form-urlencoded", "phone=%2B21620111222&purpose=signUp"],
    ["plain text", "text/plain", JSON_TEXT],
    ["another JSON type", "application/ld+json", JSON_TEXT],
    ["a type that starts alike", "application/jsonp", JSON_TEXT],
    ["another charset", "application/json; charset=utf-16le", Buffer.from(JSON_TEXT, "utf16le")],
    ["latin1", "application/json; charset=iso-8859-1", JSON_TEXT],
    ["UTF-16 not announced", "application/json", Buffer.from(JSON_TEXT, "utf16le")],
    ["UTF-16 with its mark", "application/json", Buffer.from(`\uFEFF${JSON_TEXT}`, "utf16le")],
    ["a byte-order mark", "application/json", `\uFEFF${JSON_TEXT}`],
    ["bytes that are not UTF-8", "application/json", Buffer.from(`{"phone":"\xe9"}`, "latin1")],
  ])("SEC1: %s is 415 in the error format, before the handler", async (_, type, payload) => {
    const res = await send(payload, { "content-type": type });
    expect([res.status, res.body.error.code, res.body.error.fields]).toEqual([
      415,
      "VALIDATION_FAILED",
      [{ name: "body", reason: "invalidBody" }],
    ]);
    expect(res.body.error.trace_id).toBeTruthy();
    expect(ran).toEqual([]);
  });

  it("SEC1: a multipart form on a route that takes none is 415", async () => {
    const form = multipartForm({ phone: "+21620111222" });
    expect((await send(form.payload, form.headers)).status).toBe(415);
    expect(ran).toEqual([]);
  });

  it("SEC1: a body with no type is 415; a type that is not one too", async () => {
    const port = (app.getHttpServer().address() as AddressInfo).port;
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(
        { port, host: "127.0.0.1", method: "POST", path: "/v1/phone-checks" },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on("error", reject);
      req.end(JSON_TEXT);
    });
    expect(status).toBe(415);
    expect((await send(JSON_TEXT, { "content-type": "json" })).status).toBe(415);
    expect(ran).toEqual([]);
  });

  it("SEC1: an unknown route is 404 whatever the type of the body", async () => {
    for (const [type, payload] of [
      ["application/x-www-form-urlencoded", "a=1"],
      ["text/plain", "a"],
      ["application/json", "\uFEFF{}"],
    ] as const) {
      const res = await app.inject({
        method: "POST",
        url: "/v1/nothing-here",
        payload,
        headers: { "content-type": type },
      });
      expect([type, res.statusCode]).toEqual([type, 404]);
    }
    const form = multipartForm({ a: "1" });
    const res = await app.inject({ method: "POST", url: "/v1/nothing-here", ...form });
    expect(res.statusCode).toBe(404);
  });

  it("SEC1: broken JSON stays a 400, and so does a key that would change an object's prototype", async () => {
    for (const text of ["{", '{"__proto__":{"a":1}}'])
      expect((await send(text, { "content-type": "application/json" })).status).toBe(400);
    expect(ran).toEqual([]);
  });

  it("SEC1: a call with no body passes whatever type its client adds (Android adds a form's)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/offer-opt-outs/AAAAAAAAAAAAAAAAAAAAAA",
      headers: { "content-type": "application/octet-stream", "content-length": "0" },
    });
    expect(res.statusCode).toBe(204);
    expect(ran).toHaveLength(1);
    // a route that needs a body still says so
    const missing = await send("", { "content-type": "application/x-www-form-urlencoded" });
    expect([missing.status, missing.body.error.fields]).toEqual([
      400,
      [{ name: "body", reason: "required" }],
    ]);
  });

  it("SEC1 BO-18: the unsubscribe form of a mailbox (RFC 8058) still passes, unread", async () => {
    const post = (type: string) =>
      app.inject({
        method: "POST",
        url: "/v1/offer-opt-outs/AAAAAAAAAAAAAAAAAAAAAA",
        payload: "List-Unsubscribe=One-Click",
        headers: { "content-type": type },
      });
    expect((await post("application/x-www-form-urlencoded")).statusCode).toBe(204);
    expect((await post("text/plain")).statusCode).toBe(415);
  });
});

describe("SEC1 R102: a route that sends a code or a message takes no request of another site", () => {
  const json = { "content-type": "application/json" };

  it.each<[string, Record<string, string>, number]>([
    ["neither header (the Android apps, a server)", {}, 202],
    ["the site itself", { origin: ORIGIN, "sec-fetch-site": "same-origin" }, 202],
    ["another host of ours, allowed", { origin: ORIGIN, "sec-fetch-site": "same-site" }, 202],
    ["an Origin that is not allowed", { origin: "https://other.example" }, 403],
    ["an opaque Origin", { origin: "null" }, 403],
    ["marked cross-site, no Origin", { "sec-fetch-site": "cross-site" }, 403],
    ["SEC9 marked cross-site in other letters", { "sec-fetch-site": "Cross-Site" }, 403],
    ["SEC9 the site itself, in capitals", { origin: ORIGIN.toUpperCase() }, 202],
    [
      "marked cross-site, an allowed Origin",
      { origin: ORIGIN, "sec-fetch-site": "cross-site" },
      403,
    ],
  ])("SEC1: %s", async (_, headers, status) => {
    const res = await send(JSON_TEXT, { ...json, ...headers });
    expect(res.status).toBe(status);
    expect(ran).toHaveLength(status === 202 ? 1 : 0);
    if (status === 403) expect(res.body.error.code).toBe("ACCESS_DENIED");
  });

  it("SEC1: a bearer does not open it", async () => {
    const headers = { ...json, origin: "https://other.example", authorization: "Bearer abc" };
    expect((await send(JSON_TEXT, headers)).status).toBe(403);
  });

  it("SEC1: a public route that sends nothing is as before", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/quotes",
      payload: {},
      headers: { origin: "https://other.example" },
    });
    expect(res.statusCode).toBe(400);
  });

  it("SEC1: the routes are public ones of the contract", () => {
    const operations = loadOperations();
    expect([...OWN_SITE_ONLY].sort()).toEqual([
      "createContactRequest",
      "createDriverApplication",
      "createPasswordReset",
      "createPhoneCheck",
      "sendDriverRegistrationCode",
      "startDriverApplication",
    ]);
    for (const id of OWN_SITE_ONLY) expect(operations.get(id)?.roles, id).toEqual(["public"]);
  });
});

describe("SEC1 R102: valid JSON is never a 415", () => {
  const operations = [...loadOperations().values()].filter((o) => o.body && !o.multipart);

  /** One handler per route of the contract that takes JSON, at its real path: its own body limit and hooks are the app's. */
  @Controller()
  class EveryJsonRoute {}
  const verbs = { post: Post, put: Put, patch: Patch, delete: Delete } as const;
  for (const o of operations) {
    const proto = EveryJsonRoute.prototype as unknown as Record<string, () => object>;
    proto[o.operationId] = () => ({});
    const descriptor = Object.getOwnPropertyDescriptor(proto, o.operationId)!;
    const path = o.path.replaceAll("{", ":").replaceAll("}", "");
    verbs[o.method.toLowerCase() as keyof typeof verbs](path)(proto, o.operationId, descriptor);
    Operation(o.operationId)(proto, o.operationId, descriptor);
  }

  it("SEC1: on every route of the contract that takes JSON, in any language", async () => {
    const every = await createApp(
      { trustProxy: false },
      { controllers: [EveryJsonRoute], sessions: new NoSession() },
    );
    try {
      expect(operations.length).toBeGreaterThan(100);
      const refused: string[] = [];
      for (const o of operations) {
        const res = await every.inject({
          method: o.method as "POST",
          url: o.path.replace(/\{[^}]+\}/g, "11111111-1111-4111-8111-111111111111"),
          payload: JSON.stringify({ note: "Tunis, été, تونس, 🚚" }),
          headers: { "content-type": "application/json" },
        });
        if ([404, 415].includes(res.statusCode) || res.statusCode >= 500)
          refused.push(`${o.operationId} ${res.statusCode}`);
      }
      expect(refused).toEqual([]);
    } finally {
      await every.close();
    }
  }, 60_000);
});

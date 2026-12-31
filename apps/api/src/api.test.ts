import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Body, Controller, Get, HttpCode, Patch, Post } from "@nestjs/common";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { createApp } from "./app.ts";
import { Operation } from "./http/operation.ts";
import { type Actor, type Credentials, SessionResolver } from "./http/session.ts";
import { bundledSpecPath } from "./http/spec.ts";

const KEY = randomUUID();
let handlerRuns = 0;
let slow = false;

/** Stand-ins for the handlers of PR 4, bound to real operationIds of the contract. */
let lastBody: unknown;
@Controller("v1")
class StubController {
  @Post("quotes")
  @Operation("createQuote")
  quote(@Body() body: unknown) {
    return body;
  }
  @Post("orders")
  @Operation("createOrder")
  async order(@Body() body: { quote_id: string }) {
    handlerRuns += 1;
    lastBody = body;
    const n = handlerRuns;
    if (slow) await new Promise((r) => setTimeout(r, 50));
    return { n, quote_id: body.quote_id };
  }
  @Get("customers")
  @HttpCode(200)
  @Operation("findCustomer")
  customer() {
    return {
      id: "11111111-1111-4111-8111-111111111111",
      kind: "customer",
      name: "Test",
      phone_verified: true,
    };
  }
  @Get("orders")
  @HttpCode(200)
  @Operation("listOrders")
  list() {
    return { items: [], next_cursor: null };
  }
  @Patch("me")
  @Operation("updateMe")
  updateMe() {
    return {};
  }

  @Get("me")
  @HttpCode(200)
  @Operation("getMe")
  me() {
    return { ok: true };
  }
}

class FakeSessions extends SessionResolver {
  /** The cookie value is the role, and the account is named after it plus an optional suffix. */
  override async resolve({ cookies }: Credentials): Promise<Actor | null> {
    const raw = cookies.session;
    if (!raw) return null;
    const [role = "", account = role] = raw.split(":");
    return { accountId: `acc-${account}`, userId: "u", role: role as Actor["role"] };
  }
}

const spec = parse(readFileSync(bundledSpecPath(), "utf8"));
const ajv = new Ajv2020({ strict: false, validateSchema: false });
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const deref = (node: Json): Json =>
  typeof node.$ref === "string"
    ? deref(
        node.$ref
          .split("/")
          .slice(1)
          .reduce((n: Json, k: string) => n[k], spec),
      )
    : node;
/** Checks a body against the contract's schema for that status. It can fail (RV-12). */
const matchesContract = (path: string, method: string, status: number, body: unknown) => {
  const response = deref(spec.paths[path][method].responses[String(status)]);
  return ajv.compile({
    ...response.content["application/json"].schema,
    components: spec.components,
  })(body);
};

const order = {
  quote_id: "11111111-1111-4111-8111-111111111111",
  accepted_total_millimes: 8000,
  sender: {
    name: "Test Sender",
    phone: "+21620000001",
    address: { text: "Rue 1" },
    slot: { start_at: "2026-11-20T08:00:00Z", end_at: "2026-11-20T10:00:00Z" },
  },
  recipient: { name: "Test Recipient", phone: "+21620000002", address: { text: "Rue 2" } },
  parcel: { type: "small", parcels: [{ weight_g: 1500 }], content: "documents" },
  service: { code: "express" },
  payment_mode: "cashPickup",
  terms_accepted: true,
};

let app: NestFastifyApplication;
beforeAll(async () => {
  app = await createApp(
    { trustProxy: false },
    { controllers: [StubController], sessions: new FakeSessions() },
  );
});
afterAll(() => app.close());

const send = (
  method: "GET" | "POST" | "PATCH",
  url: string,
  init: { payload?: unknown; headers?: Record<string, string> } = {},
) =>
  app.inject({ method, url, payload: init.payload as object | undefined, headers: init.headers });

const as = (session: string, key: string | null = KEY): Record<string, string> => ({
  cookie: `session=${session}`,
  ...(key ? { "idempotency-key": key } : {}),
});

describe("health and errors", () => {
  it("answers getHealth as the contract says", async () => {
    const r = await send("GET", "/v1/health");
    expect(r.statusCode).toBe(200);
    expect(matchesContract("/v1/health", "get", 200, r.json())).toBe(true);
    expect(matchesContract("/v1/health", "get", 200, { status: "down" })).toBe(false);
  });

  it("answers an unknown route 404 NOT_FOUND in the error shape", async () => {
    const r = await send("GET", "/v1/nope");
    expect(r.statusCode).toBe(404);
    expect(r.json().error.code).toBe("NOT_FOUND");
    expect(r.json().error.trace_id).toBeTruthy();
    expect(r.json().error.fields).toEqual([]);
  });

  it("follows Accept-Language, falls back to fr, and never changes the code", async () => {
    const get = (lang: string) => send("GET", "/v1/nope", { headers: { "accept-language": lang } });
    const [en, ar, other] = await Promise.all([get("en-GB,fr;q=0.5"), get("ar"), get("de")]);
    expect(en.json().error.message).toBe("Resource not found.");
    expect(ar.json().error.message).not.toBe(en.json().error.message);
    expect(other.json().error.message).toBe("Ressource introuvable.");
    expect([en, ar, other].map((r) => r.json().error.code)).toEqual([
      "NOT_FOUND",
      "NOT_FOUND",
      "NOT_FOUND",
    ]);
  });

  it("refuses broken JSON with 400 VALIDATION_FAILED", async () => {
    const r = await app.inject({
      method: "POST",
      url: "/v1/quotes",
      payload: "{oops",
      headers: { "content-type": "application/json" },
    });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe("VALIDATION_FAILED");
  });
});

describe("order of checks: auth 401, roles 403, validation 400, handler", () => {
  it("401 before anything else, even with an invalid body", async () => {
    const r = await send("PATCH", "/v1/me", { payload: { name: 5 } });
    expect(r.statusCode).toBe(401);
    expect(r.json().error.code).toBe("AUTH_REQUIRED");
  });

  it("#181: a route open to a guest (createOrder) takes no session, so an invalid body is a 400, not a 401", async () => {
    const r = await send("POST", "/v1/orders", {
      payload: {},
      headers: { "idempotency-key": KEY },
    });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe("VALIDATION_FAILED");
  });

  it("403 for a role the contract does not list, before validation", async () => {
    const r = await send("POST", "/v1/orders", { payload: {}, headers: as("driver") });
    expect(r.statusCode).toBe(403);
    expect(r.json().error.code).toBe("ACCESS_DENIED");
  });

  it("400 with the failing fields once allowed", async () => {
    const r = await send("POST", "/v1/orders", {
      payload: { extra: 1 },
      headers: as("individual"),
    });
    expect(r.statusCode).toBe(400);
    const names = r.json().error.fields.map((f: { name: string }) => f.name);
    expect(names).toContain("quote_id");
    expect(names).toContain("extra");
  });

  it("400 for a missing or malformed Idempotency-Key", async () => {
    const none = await send("POST", "/v1/orders", {
      payload: order,
      headers: as("individual", null),
    });
    const bad = await send("POST", "/v1/orders", {
      payload: order,
      headers: as("individual", "x"),
    });
    for (const r of [none, bad]) {
      expect(r.statusCode).toBe(400);
      expect(r.json().error.fields.map((f: { name: string }) => f.name)).toContain(
        "Idempotency-Key",
      );
    }
  });

  it("each error body matches the contract's schema for its status, and only that one", async () => {
    const r = await send("POST", "/v1/orders", { payload: {}, headers: as("driver") });
    expect(matchesContract("/v1/orders", "post", 403, r.json())).toBe(true);
    expect(matchesContract("/v1/orders", "post", 401, r.json())).toBe(false);
  });

  it("needs no session on a public route", async () => {
    const r = await send("POST", "/v1/quotes", { payload: { service: "nope" } });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe("VALIDATION_FAILED");
  });

  it("accepts a valid order and reaches the handler", async () => {
    handlerRuns = 0;
    const r = await send("POST", "/v1/orders", {
      payload: order,
      headers: as("individual:ok", "9a0b1c2d-0000-4000-8000-000000000001"),
    });
    expect(r.statusCode).toBe(201);
    expect(handlerRuns).toBe(1);
  });
});

describe("SEC8 the typed texts of a body", () => {
  const typed = (name: string, text = "Rue 1") => ({
    ...order,
    sender: { ...order.sender, name, address: { text, landmark: "قُرْبَ المَسْجِدِ \u200f👨‍👩‍👧 ❤️" } },
  });
  const key = (n: number) => `8c0b1c2d-0000-4000-8000-00000000000${n}`;

  it("SEC8: the handler gets them clean, and Arabic, accents and emoji as they were typed", async () => {
    const r = await send("POST", "/v1/orders", {
      payload: typed(`He\u0301le\u0300ne\u202e${"\u0301".repeat(50)}`, "\u2066Rue 1\u2069"),
      headers: as("individual:sec8", key(1)),
    });
    expect(r.statusCode, r.body).toBe(201);
    expect((lastBody as typeof order).sender).toMatchObject({
      name: `He\u0301le\u0300ne${"\u0301".repeat(4)}`,
      address: { text: "Rue 1", landmark: "قُرْبَ المَسْجِدِ 👨‍👩‍👧 ❤️" },
      phone: "+21620000001",
    });
  });

  it("SEC8: a text with nothing left is refused like an empty one", async () => {
    const r = await send("POST", "/v1/orders", {
      payload: typed("Test", "\u202e\u200f"),
      headers: as("individual:sec8", key(2)),
    });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.fields).toEqual([{ name: "sender.address.text", reason: "minLength" }]);
  });

  it("SEC8: the same call sent twice is still one call", async () => {
    handlerRuns = 0;
    const init = { payload: typed("A\u200e B"), headers: as("individual:sec8", key(3)) };
    const first = await send("POST", "/v1/orders", init);
    const again = await send("POST", "/v1/orders", init);
    expect([again.statusCode, again.json()]).toEqual([201, first.json()]);
    expect(handlerRuns).toBe(1);
  });
});

describe("idempotency (R202)", () => {
  const key = (n: number) => `3b4c5d6e-0000-4000-8000-00000000000${n}`;

  it("replays the first answer and runs the handler once", async () => {
    handlerRuns = 0;
    const first = await send("POST", "/v1/orders", {
      payload: order,
      headers: as("individual:a", key(1)),
    });
    const again = await send("POST", "/v1/orders", {
      payload: order,
      headers: as("individual:a", key(1)),
    });
    expect(again.statusCode).toBe(first.statusCode);
    expect(again.json()).toEqual(first.json());
    expect(handlerRuns).toBe(1);
  });

  it("answers 409 KEY_REUSED for the same key with other content", async () => {
    await send("POST", "/v1/orders", { payload: order, headers: as("individual:b", key(2)) });
    const r = await send("POST", "/v1/orders", {
      payload: { ...order, accepted_total_millimes: 9000 },
      headers: as("individual:b", key(2)),
    });
    expect(r.statusCode).toBe(409);
    expect(r.json().error.code).toBe("KEY_REUSED");
    expect(matchesContract("/v1/orders", "post", 409, r.json())).toBe(true);
  });

  it("does not share a key between two accounts", async () => {
    handlerRuns = 0;
    await send("POST", "/v1/orders", { payload: order, headers: as("individual:c", key(3)) });
    await send("POST", "/v1/orders", { payload: order, headers: as("individual:d", key(3)) });
    expect(handlerRuns).toBe(2);
  });

  it("makes a concurrent second call wait and get the same answer", async () => {
    handlerRuns = 0;
    slow = true;
    try {
      const [a, b] = await Promise.all([
        send("POST", "/v1/orders", { payload: order, headers: as("individual:e", key(4)) }),
        send("POST", "/v1/orders", { payload: order, headers: as("individual:e", key(4)) }),
      ]);
      expect(handlerRuns).toBe(1);
      expect(b.json()).toEqual(a.json());
    } finally {
      slow = false;
    }
  });
});

describe("BO-03 BO-04 DR04 DR12 GH-221: the guard in front of findCustomer and the staff filters of listOrders", () => {
  const PHONE = "/v1/customers?phone=%2B21620000001";

  it.each(["agent", "operations", "admin"])(
    "DR04 DR12: %s may look a customer up by phone",
    async (role) => {
      const r = await send("GET", PHONE, { headers: as(role, null) });
      expect(r.statusCode).toBe(200);
      expect(matchesContract("/v1/customers", "get", 200, r.json())).toBe(true);
    },
  );

  it.each([
    "individual",
    "merchant",
    "driver",
    "logistics",
    "customer_service",
    "accountant",
    "management",
    "cashier",
  ])("DR04: %s gets 403 ACCESS_DENIED on findCustomer, before the phone is read", async (role) => {
    const r = await send("GET", "/v1/customers", { headers: as(role, null) });
    expect([r.statusCode, r.json().error.code]).toEqual([403, "ACCESS_DENIED"]);
  });

  it("findCustomer needs a session", async () => {
    expect((await send("GET", PHONE)).statusCode).toBe(401);
  });

  it.each([
    "",
    "?phone=",
    "?phone=20123456",
    "?phone=%2B21620123",
    "?phone=%2B33612345678",
    "?phone=%2B216201234567",
  ])(
    "findCustomer with %j as the query is 400 VALIDATION_FAILED on `phone` (no other search, no list)",
    async (query) => {
      const r = await send("GET", `/v1/customers${query}`, { headers: as("agent", null) });
      expect(r.statusCode).toBe(400);
      expect(r.json().error.fields.map((f: { name: string }) => f.name)).toContain("phone");
    },
  );

  it.each([
    "q=abc",
    "service=express&service=standard",
    "zone=11111111-1111-4111-8111-111111111111",
    "driver_id=11111111-1111-4111-8111-111111111111",
    "unassigned=true",
    "unassigned=false",
    "late=true",
  ])(
    "%s: well-formed staff filters pass the guard for every list role (a customer is refused by the service, not here)",
    async (query) => {
      for (const role of ["individual", "agent", "logistics", "customer_service"]) {
        const r = await send("GET", `/v1/orders?${query}`, { headers: as(role, null) });
        expect([role, r.statusCode]).toEqual([role, 200]);
      }
    },
  );

  it.each([
    "q=",
    `q=${"x".repeat(101)}`,
    "service=air",
    "zone=nope",
    "driver_id=1",
    "unassigned=maybe",
    "late=1x",
  ])("BO-03: %s is 400 VALIDATION_FAILED from the contract", async (query) => {
    const r = await send("GET", `/v1/orders?${query}`, { headers: as("agent", null) });
    expect([r.statusCode, r.json().error.code]).toEqual([400, "VALIDATION_FAILED"]);
  });
});

/** The three public `/v1/staff/` routes and the two staff-or-not ones the door rule is tried on. */
@Controller("v1")
class DoorStubController {
  @Post("staff/sessions")
  @Operation("createStaffSession")
  signIn() {
    return {};
  }
  @Post("staff/invitations/open")
  @HttpCode(200)
  @Operation("openStaffInvitation")
  open() {
    return {};
  }
  @Post("staff/invitations/accept")
  @HttpCode(204)
  @Operation("acceptStaffInvitation")
  accept() {}
  @Get("me")
  @HttpCode(200)
  @Operation("getMe")
  me() {
    return { ok: true };
  }
}

describe("T60 STAFF_ACCESS: which door staff may use", () => {
  const apps = {} as Record<"backoffice" | "any", NestFastifyApplication>;
  beforeAll(async () => {
    for (const staffAccess of ["backoffice", "any"] as const)
      apps[staffAccess] = await createApp(
        { trustProxy: false },
        { controllers: [DoorStubController], sessions: new FakeSessions(), staffAccess },
      );
  });
  afterAll(async () => {
    await apps.backoffice.close();
    await apps.any.close();
  });

  const STAFF_ROUTES = [
    ["/v1/staff/sessions", { identifier: "a@b.tn", password: "password-x", code: "123456" }, 201],
    ["/v1/staff/invitations/open", { token: "t".repeat(43) }, 200],
    [
      "/v1/staff/invitations/accept",
      { token: "t".repeat(43), password: "password-long-enough", code: "123456" },
      204,
    ],
  ] as const;
  const door = (value?: string): Record<string, string> =>
    value === undefined ? {} : { "x-gofast-door": value };
  const me = (access: "backoffice" | "any", role: string, value?: string) =>
    apps[access].inject({
      method: "GET",
      url: "/v1/me",
      headers: { cookie: `session=${role}`, ...door(value) },
    });

  it.each([undefined, "public", "lan", "public, vpn"])(
    "T60 a staff session by door %s is 403 ACCESS_DENIED",
    async (value) => {
      for (const role of ["agent", "admin"]) {
        const r = await me("backoffice", role, value);
        expect([r.statusCode, r.json().error.code]).toEqual([403, "ACCESS_DENIED"]);
      }
    },
  );

  it.each(["vpn", "tunnel"])("T60 a staff session by door %s passes", async (value) => {
    expect((await me("backoffice", "agent", value)).statusCode).toBe(200);
  });

  it("T60 drivers, customers and merchants are not staff here: the public door serves them", async () => {
    for (const role of ["driver", "individual", "merchant"])
      expect([role, (await me("backoffice", role, "public")).statusCode]).toEqual([role, 200]);
  });

  it.each(STAFF_ROUTES)(
    "T60 %s is refused but by the VPN and the tunnel, before its body is read",
    async (url, payload, ok) => {
      for (const value of [undefined, "public"]) {
        const r = await apps.backoffice.inject({
          method: "POST",
          url,
          payload: {},
          headers: door(value),
        });
        expect([r.statusCode, r.json().error.code]).toEqual([403, "ACCESS_DENIED"]);
      }
      for (const value of ["vpn", "tunnel"]) {
        const r = await apps.backoffice.inject({
          method: "POST",
          url,
          payload,
          headers: door(value),
        });
        expect(r.statusCode).toBe(ok);
      }
    },
  );

  it("T60 with `any` nothing changes: every door and no door", async () => {
    for (const value of [undefined, "public"]) {
      expect((await me("any", "admin", value)).statusCode).toBe(200);
      for (const [url, payload, ok] of STAFF_ROUTES) {
        const r = await apps.any.inject({ method: "POST", url, payload, headers: door(value) });
        expect(r.statusCode).toBe(ok);
      }
    }
  });
});

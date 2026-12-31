import { beforeEach, describe, expect, it, vi } from "vitest";
import type { components, ErrorBody, ErrorCode } from "@fastgo/contract";
import { useMemoryStorage } from "../storage";
import type { Session } from "../data/session";
import { AuthRequiredError, NetworkError, ServerError } from "./errors";
import { createApiClient } from "./client";
import { createApiClaims } from "./claims";

/**
 * ESP-06 (GH-33): the claims on the real API (/v1/tickets). Fake fetch, no network. Bodies are typed
 * on the generated contract, so a field or a code that is not in it does not compile (RV-12 twin:
 * the e2e fakes are typed the same way). EX10 and T30: no internal note and no staff id can reach a
 * screen, because the contract has none to give. Fake data only.
 */

type Summary = components["schemas"]["TicketSummary"];
type Detail = components["schemas"]["TicketDetail"];
type Message = components["schemas"]["TicketMessage"];
type Order = components["schemas"]["Order"];

const json = (status: number, data: unknown) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const err = (code: ErrorCode, fields: components["schemas"]["FieldError"][] = []): ErrorBody => ({
  error: { code, message: "SERVER TEXT, never shown", fields, trace_id: "tr-33" },
});

const SESSION = { accountId: "acc-1", userId: "usr-1" } as unknown as Session;
const CODE = "FG-7K4M-2QXP";

const summary = (over: Partial<Summary> = {}): Summary => ({
  ref: "T-2041",
  order_code: CODE,
  category: "damage",
  state: "open",
  created_at: "2026-12-01T09:00:00.000Z",
  updated_at: "2026-12-02T09:00:00.000Z",
  ...over,
});
const message = (over: Partial<Message> = {}): Message => ({
  id: "0b6f7f0e-1111-4222-8333-000000000001",
  author: "client",
  body: "Le colis est abîmé.",
  created_at: "2026-12-01T09:00:00.000Z",
  attachments: [],
  ...over,
});
const detail = (over: Partial<Detail> = {}): Detail => ({
  ...summary(),
  messages: [message(), message({ id: "0b6f7f0e-1111-4222-8333-000000000002", author: "staff" })],
  reopenable_until: null,
  found_on: "2026-12-01",
  found_time: null,
  report_delay_hours: 48,
  answer_hours: 48,
  ...over,
});

type Call = {
  method: string;
  path: string;
  search: string;
  body: string;
  key: string | null;
  type: string | null;
};

function setup(respond: (call: Call) => Promise<Response> | Response) {
  const calls: Call[] = [];
  const fetchImpl = vi.fn(async (request: Request) => {
    const url = new URL(request.url);
    const call: Call = {
      method: request.method,
      path: url.pathname,
      search: url.search,
      body: await request.text(),
      key: request.headers.get("Idempotency-Key"),
      type: request.headers.get("Content-Type"),
    };
    calls.push(call);
    return respond(call);
  });
  const claims = createApiClaims(createApiClient({ fetch: fetchImpl, baseUrl: "http://web.test" }));
  return { calls, claims };
}

beforeEach(() => useMemoryStorage());

describe("api claims adapter: capabilities (RV-28)", () => {
  it("a message over the cap is a client problem", () => {
    const { claims } = setup(() => json(500, {}));
    expect(claims.kind).toBe("api");
    expect(claims.messageProblem("ok")).toBeNull();
    expect(claims.messageProblem("x".repeat(2000))).toBeNull();
    expect(claims.messageProblem("x".repeat(2001))).toBe("tooLong");
  });

  it("S2: the cap counts the text as sent (the contract's maxLength), not the trimmed text", () => {
    const { claims } = setup(() => json(500, {}));
    expect(claims.messageProblem("x".repeat(1995) + "\n".repeat(10))).toBe("tooLong");
    expect(claims.messageProblem(`  ${"x".repeat(2000)}`)).toBe("tooLong");
    expect(claims.messageProblem("x".repeat(1990) + "\n".repeat(10))).toBeNull();
    // Code points, as the API's Ajv counts them: 2000 emoji are 4000 UTF-16 units and still fit.
    expect(claims.messageProblem("😀".repeat(2000))).toBeNull();
    expect(claims.messageProblem("😀".repeat(2001))).toBe("tooLong");
  });
});

describe("api claims adapter, list (C06, GET /v1/tickets)", () => {
  it("maps the rows as the API sorts them (state to_complete is toComplete)", async () => {
    const { claims, calls } = setup(() =>
      json(200, {
        items: [
          summary({ ref: "T-2042", state: "to_complete" }),
          summary({ ref: "T-2041", state: "archived", category: "other" }),
        ],
        next_cursor: "c-2",
      }),
    );
    const page = await claims.list(SESSION);
    expect(page.nextCursor).toBe("c-2");
    expect(page.items).toEqual([
      {
        ref: "T-2042",
        category: "damage",
        orderCode: CODE,
        state: "toComplete",
        updatedAt: "2026-12-02T09:00:00.000Z",
      },
      {
        ref: "T-2041",
        category: "other",
        orderCode: CODE,
        state: "archived",
        updatedAt: "2026-12-02T09:00:00.000Z",
      },
    ]);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /v1/tickets"]);
  });

  it("GH-239: the next page is asked with the cursor of the one before", async () => {
    const { claims, calls } = setup(() => json(200, { items: [summary()], next_cursor: null }));
    expect((await claims.list(SESSION, "c-2")).nextCursor).toBeNull();
    expect(calls.map((c) => c.search)).toEqual(["?cursor=c-2"]);
  });

  it("a category the web does not know is shown as other, never as a raw key", async () => {
    const { claims } = setup(() =>
      json(200, { items: [summary({ category: "new-kind" })], next_cursor: null }),
    );
    expect((await claims.list(SESSION)).items[0]?.category).toBe("other");
  });

  it("EX10: 401 throws AuthRequiredError, 5xx a ServerError with the trace id, a cut a NetworkError", async () => {
    await expect(
      setup(() => json(401, err("AUTH_REQUIRED"))).claims.list(SESSION),
    ).rejects.toBeInstanceOf(AuthRequiredError);
    const failing = setup(() => json(500, err("INTERNAL_ERROR"))).claims.list(SESSION);
    await expect(failing).rejects.toMatchObject({ name: "ServerError", traceId: "tr-33" });
    await expect(
      setup(() => json(403, err("ACCESS_DENIED"))).claims.list(SESSION),
    ).rejects.toBeInstanceOf(ServerError);
    const cut = setup(() => Promise.reject(new Error("cut"))).claims.list(SESSION);
    await expect(cut).rejects.toBeInstanceOf(NetworkError);
  });
});

describe("api claims adapter, detail (C07, GET /v1/tickets/{ref})", () => {
  it("EX10 T30: maps the thread, the authors and the reopen window; no invoice, no order facts", async () => {
    const { claims, calls } = setup(() =>
      json(200, detail({ state: "resolved", reopenable_until: "2027-01-01T09:00:00.000Z" })),
    );
    const result = await claims.get(SESSION, "T-2041");
    expect(result.status).toBe("found");
    if (result.status !== "found") return;
    const { claim } = result;
    expect(claim).toMatchObject({
      ref: "T-2041",
      category: "damage",
      state: "resolved",
      invoiceNumber: null,
      reopenableUntil: "2027-01-01T09:00:00.000Z",
      canReply: false,
      canReopen: true,
    });
    expect(claim.messages.map((m) => [m.from, m.attachments])).toEqual([
      ["you", []],
      ["staff", []],
    ]);
    // RV-28: the order block carries the code only; the rules block must not print "no declared value".
    expect(claim.order).toEqual({
      code: CODE,
      service: null,
      declaredValueMillimes: null,
      declaredValueUnknown: true,
      deliveredAt: null,
    });
    expect(JSON.stringify(claim)).not.toMatch(/internal|isInternal|staff-|authorId/);
    expect(calls[0]).toMatchObject({ method: "GET", path: "/v1/tickets/T-2041" });
  });

  it("R801 R804: the delay and the answer time are the claim's own (72 h, 24 h)", async () => {
    const { claims } = setup(() => json(200, detail({ report_delay_hours: 72, answer_hours: 24 })));
    const result = await claims.get(SESSION, "T-2041");
    if (result.status !== "found") throw new Error("not found");
    expect(result.claim).toMatchObject({ reportDelayHours: 72, answerHours: 24 });
  });

  it("an open claim can be answered, not reopened; to_complete can be answered; archived is read-only", async () => {
    const rows = [
      ["open", true, false],
      ["to_complete", true, false],
      ["resolved", false, true],
      ["archived", false, false],
    ] as const;
    for (const [state, reply, reopen] of rows) {
      const { claims } = setup(() =>
        json(
          200,
          detail({
            state,
            reopenable_until: state === "resolved" ? "2027-01-01T00:00:00.000Z" : null,
          }),
        ),
      );
      const result = await claims.get(SESSION, "T-2041");
      if (result.status !== "found") throw new Error("expected found");
      expect([state, result.claim.canReply, result.claim.canReopen]).toEqual([
        state,
        reply,
        reopen,
      ]);
    }
  });

  it("EX10: 404 is notFound (another account's claim, like an unknown one); a malformed reference never leaves the browser", async () => {
    const { claims, calls } = setup(() => json(404, err("NOT_FOUND")));
    expect(await claims.get(SESSION, "T-2041")).toEqual({ status: "notFound" });
    expect(await claims.get(SESSION, "../me")).toEqual({ status: "notFound" });
    expect(calls).toHaveLength(1);
  });

  it("401 and 5xx throw", async () => {
    await expect(
      setup(() => json(401, err("AUTH_REQUIRED"))).claims.get(SESSION, "T-2041"),
    ).rejects.toBeInstanceOf(AuthRequiredError);
    await expect(
      setup(() => json(500, err("INTERNAL_ERROR"))).claims.get(SESSION, "T-2041"),
    ).rejects.toBeInstanceOf(ServerError);
  });
});

describe("api claims adapter, context (C07 opening)", () => {
  const order = (over: Partial<Order> = {}): Order => ({
    id: "0b6f7f0e-1111-4222-8333-0000000000aa",
    tracking_number: CODE,
    address_unconfirmed: false,
    departure: { zone_id: "z1", zone_name: "Tunis" },
    arrival: { zone_id: "z2", zone_name: "Sfax" },
    pickup_slot: { start_at: "2026-12-01T08:00:00Z", end_at: "2026-12-01T10:00:00Z" },
    status: "confirmed",
    service: "express",
    payment_mode: "cashPickup",
    freight_payer: "sender",
    total_millimes: 12500,
    lines: [{ kind: "base", unit_millimes: 8000, count: 1, millimes: 8000 }],
    created_at: "2026-11-30T08:00:00.000Z",
    eta_at: "2026-12-01T12:00:00Z",
    sender: { name: "Amel Test", phone: "+21698000001", address: "1 rue A", city: "Tunis" },
    recipient: { name: "Sami Test", phone: "+21698000002", address: "2 rue B", city: "Sfax" },
    parcels: [
      {
        id: "p1",
        index: 1,
        barcode: "BC-1",
        type: "medium",
        weight_declared_g: 1500,
        weight_measured_g: null,
        weight_tolerance_g: 500,
        proof_level: "codeOrPhotoWithPosition",
        proof_at: null,
        status: "to_collect",
        attempts: 0,
        cod_millimes: 0,
      },
    ],
    loss_reported: false,
    cancel: null,
    cancel_option: { option: "free", fee_millimes: null },
    fragile: false,
    cod_total_millimes: 0,
    ...over,
  });

  it("a number that is no invoice number: notFound, no call", async () => {
    const { claims, calls } = setup(() => json(500, {}));
    expect(await claims.context(SESSION, { commande: null, facture: "F-2026-0001" })).toEqual({
      status: "notFound",
    });
    expect(calls).toHaveLength(0);
  });

  it("?commande: the order is read by its tracking number and must carry that number (RV-32)", async () => {
    const { claims, calls } = setup(() => json(200, { items: [order()], next_cursor: null }));
    const result = await claims.context(SESSION, { commande: CODE, facture: null });
    expect(result).toEqual({
      status: "ready",
      invoiceNumber: null,
      orders: [{ code: CODE, service: "express", createdAt: "2026-11-30T08:00:00.000Z" }],
      selected: {
        code: CODE,
        service: "express",
        declaredValueMillimes: null,
        declaredValueUnknown: true,
        deliveredAt: null,
      },
      reportDelayHours: null,
      answerHours: null,
    });
    expect(calls[0]?.search).toContain(`tracking=${CODE}`);
    // A lost filter answering another order is not that order.
    const other = setup(() =>
      json(200, { items: [order({ tracking_number: "FG-7K4M-2QXQ" })], next_cursor: null }),
    );
    expect(await other.claims.context(SESSION, { commande: CODE, facture: null })).toEqual({
      status: "notFound",
    });
    // A malformed code never leaves the browser.
    const bad = setup(() => json(500, {}));
    expect(await bad.claims.context(SESSION, { commande: "x", facture: null })).toEqual({
      status: "notFound",
    });
    expect(bad.calls).toHaveLength(0);
  });

  it("no order chosen: every order of hers is offered, across pages", async () => {
    const { claims, calls } = setup((call) =>
      call.search.includes("cursor=c2")
        ? json(200, { items: [order({ tracking_number: "FG-3H8N-4RTV" })], next_cursor: null })
        : json(200, { items: [order()], next_cursor: "c2" }),
    );
    const result = await claims.context(SESSION, { commande: null, facture: null });
    if (result.status !== "ready") throw new Error("expected ready");
    expect(result.orders.map((o) => o.code)).toEqual([CODE, "FG-3H8N-4RTV"]);
    expect(result.selected).toBeNull();
    expect(calls).toHaveLength(2);
  });
});

describe("api claims adapter, create (POST /v1/tickets)", () => {
  const input = {
    orderCode: CODE,
    category: "damage" as const,
    finding: { foundOn: "2026-12-01", foundTime: null },
    invoiceNumber: null,
    message: "  Le colis est abîmé.  ",
    attachments: [],
  };

  it("201 sends the contract body and the key, and nothing else (no invoice, no attachment)", async () => {
    const { claims, calls } = setup(() => json(201, { ref: "T-2050" }));
    expect(await claims.create(SESSION, input, "key-1")).toEqual({
      status: "created",
      ref: "T-2050",
      replay: false,
    });
    expect(calls[0]).toMatchObject({ method: "POST", path: "/v1/tickets", key: "key-1" });
    expect(JSON.parse(calls[0]!.body)).toEqual({
      order_code: CODE,
      category: "damage",
      found_on: "2026-12-01",
      message: "  Le colis est abîmé.  ",
    });
  });

  it("T48 R801: the hour of the finding is sent when it is known; nothing is sent without a finding", async () => {
    const timed = setup(() => json(201, { ref: "T-2050" }));
    await timed.claims.create(
      SESSION,
      { ...input, finding: { foundOn: "2026-12-01", foundTime: "14:20" } },
      "k",
    );
    expect(JSON.parse(timed.calls[0]!.body)).toMatchObject({
      found_on: "2026-12-01",
      found_time: "14:20",
    });
    const other = setup(() => json(201, { ref: "T-2051" }));
    const delay = { ...input, category: "delay" as never, finding: undefined };
    await other.claims.create(SESSION, delay, "k");
    expect(other.calls[0]!.body).not.toContain("found_");
  });

  it.each([
    [400, "VALIDATION_FAILED", "found_on", "required", "foundOnRequired"],
    [400, "VALIDATION_FAILED", "found_on", "invalid", "foundOnInvalid"],
    [400, "VALIDATION_FAILED", "found_time", "invalid", "foundOnInvalid"],
    [422, "RULE_REFUSED", "found_on", "inFuture", "foundInFuture"],
    [422, "RULE_REFUSED", "found_on", "beforePickup", "foundBeforePickup"],
    [422, "RULE_REFUSED", "found_on", "reportedLate", "reportedLate"],
  ] as const)("T48 R801: %i %s on %s (%s) is %s", async (status, code, name, reason, error) => {
    const { claims } = setup(() => json(status, err(code, [{ name, reason }])));
    expect(await claims.create(SESSION, input, "k")).toEqual({ status: "refused", error });
  });

  it("T48 R801: a finding refusal on a field the form never sends for this subject is thrown, not worded", async () => {
    const { claims } = setup(() =>
      json(400, err("VALIDATION_FAILED", [{ name: "found_on", reason: "notAllowed" }])),
    );
    await expect(claims.create(SESSION, input, "k")).rejects.toBeInstanceOf(ServerError);
  });

  it("EX10: 422 orderNotFound: a foreign and an unknown order alike", async () => {
    const { claims } = setup(() =>
      json(422, err("RULE_REFUSED", [{ name: "order_code", reason: "orderNotFound" }])),
    );
    expect(await claims.create(SESSION, input, "k")).toEqual({
      status: "refused",
      error: "orderNotFound",
    });
  });

  it("400 names the field: category, a blank, a too long or a bad message", async () => {
    const bad = (name: string, reason: string) =>
      setup(() => json(400, err("VALIDATION_FAILED", [{ name, reason }]))).claims.create(
        SESSION,
        input,
        "k",
      );
    expect(await bad("category", "categoryInvalid")).toEqual({
      status: "refused",
      error: "categoryInvalid",
    });
    expect(await bad("message", "minLength")).toEqual({
      status: "refused",
      error: "messageRequired",
    });
    expect(await bad("message", "maxLength")).toEqual({
      status: "refused",
      error: "messageTooLong",
    });
    expect(await bad("message", "invalid")).toEqual({ status: "refused", error: "messageInvalid" });
  });

  it("S4: a 400 on a field the form never sends (or none) throws, it is not a message problem", async () => {
    for (const fields of [[{ name: "invoice_number", reason: "invalid" }], []]) {
      await expect(
        setup(() => json(400, err("VALIDATION_FAILED", fields))).claims.create(SESSION, input, "k"),
      ).rejects.toBeInstanceOf(ServerError);
    }
  });

  it("M4: a 403 is a refusal the screen words as such, not the network text", async () => {
    expect(
      await setup(() => json(403, err("ACCESS_DENIED"))).claims.create(SESSION, input, "k"),
    ).toEqual({ status: "refused", error: "accessDenied" });
  });

  it("ESP-06 GH-239: a 429 (the account's limit of claims) says to wait, not that the network failed", async () => {
    expect(
      await setup(() => json(429, err("TOO_MANY_ATTEMPTS"))).claims.create(SESSION, input, "k"),
    ).toEqual({ status: "refused", error: "wait" });
  });

  it("409 KEY_REUSED is idempotencyConflict; 401 throws; 5xx and a cut do not read as refused", async () => {
    expect(
      await setup(() => json(409, err("KEY_REUSED"))).claims.create(SESSION, input, "k"),
    ).toEqual({ status: "refused", error: "idempotencyConflict" });
    await expect(
      setup(() => json(401, err("AUTH_REQUIRED"))).claims.create(SESSION, input, "k"),
    ).rejects.toBeInstanceOf(AuthRequiredError);
    await expect(
      setup(() => json(500, err("INTERNAL_ERROR"))).claims.create(SESSION, input, "k"),
    ).rejects.toBeInstanceOf(ServerError);
    await expect(
      setup(() => Promise.reject(new Error("cut"))).claims.create(SESSION, input, "k"),
    ).rejects.toBeInstanceOf(NetworkError);
  });

  it("the same key and the same input send the same bytes again (a retry after a lost answer)", async () => {
    const { claims, calls } = setup(() => json(201, { ref: "T-2050" }));
    await claims.create(SESSION, input, "same");
    await claims.create(SESSION, input, "same");
    expect(calls[1]?.body).toBe(calls[0]?.body);
    expect(calls[1]?.key).toBe("same");
  });
});

describe("api claims adapter, reply (POST /v1/tickets/{ref}/messages)", () => {
  const input = { message: "Voici la précision.", attachments: [] };

  it("201 is sent, with the key and a body that is the message alone", async () => {
    const { claims, calls } = setup(() => json(201, message()));
    expect(await claims.postMessage(SESSION, "T-2041", input, "key-2")).toEqual({
      status: "sent",
      replay: false,
    });
    expect(calls[0]).toMatchObject({
      method: "POST",
      path: "/v1/tickets/T-2041/messages",
      key: "key-2",
    });
    expect(JSON.parse(calls[0]!.body)).toEqual({ message: "Voici la précision." });
  });

  it("409 STATE_CONFLICT: resolved is closed, archived is archived (EX10, R804); KEY_REUSED is a conflict", async () => {
    const conflict = (reason: string) =>
      setup(() =>
        json(409, err("STATE_CONFLICT", [{ name: "status", reason }])),
      ).claims.postMessage(SESSION, "T-2041", input, "k");
    expect(await conflict("resolved")).toEqual({ status: "closed" });
    expect(await conflict("archived")).toEqual({ status: "archived" });
    expect(
      await setup(() => json(409, err("KEY_REUSED"))).claims.postMessage(
        SESSION,
        "T-2041",
        input,
        "k",
      ),
    ).toEqual({ status: "refused", error: "idempotencyConflict" });
  });

  it("S4: 409 busy (field request) and a 409 with another reason throw: never read as closed", async () => {
    const conflict = (name: string, reason: string) =>
      setup(() => json(409, err("STATE_CONFLICT", [{ name, reason }]))).claims.postMessage(
        SESSION,
        "T-2041",
        input,
        "k",
      );
    await expect(conflict("request", "busy")).rejects.toBeInstanceOf(ServerError);
    await expect(conflict("status", "open")).rejects.toBeInstanceOf(ServerError);
  });

  it("S2 M4: a 400 maxLength on the message is too long; a 403 is a refusal", async () => {
    expect(
      await setup(() =>
        json(400, err("VALIDATION_FAILED", [{ name: "message", reason: "maxLength" }])),
      ).claims.postMessage(SESSION, "T-2041", input, "k"),
    ).toEqual({ status: "refused", error: "messageTooLong" });
    expect(
      await setup(() => json(403, err("ACCESS_DENIED"))).claims.postMessage(
        SESSION,
        "T-2041",
        input,
        "k",
      ),
    ).toEqual({ status: "refused", error: "accessDenied" });
  });

  it("404 notFound, 400 on the message, 401 throws, 5xx throws", async () => {
    expect(
      await setup(() => json(404, err("NOT_FOUND"))).claims.postMessage(
        SESSION,
        "T-2041",
        input,
        "k",
      ),
    ).toEqual({ status: "notFound" });
    expect(
      await setup(() =>
        json(400, err("VALIDATION_FAILED", [{ name: "message", reason: "minLength" }])),
      ).claims.postMessage(SESSION, "T-2041", input, "k"),
    ).toEqual({ status: "refused", error: "messageRequired" });
    await expect(
      setup(() => json(401, err("AUTH_REQUIRED"))).claims.postMessage(
        SESSION,
        "T-2041",
        input,
        "k",
      ),
    ).rejects.toBeInstanceOf(AuthRequiredError);
    await expect(
      setup(() => json(500, err("INTERNAL_ERROR"))).claims.postMessage(
        SESSION,
        "T-2041",
        input,
        "k",
      ),
    ).rejects.toBeInstanceOf(ServerError);
  });
});

describe("api claims adapter, reopen (POST /v1/tickets/{ref}/reopen)", () => {
  it("200 is reopened; no key, no body (replay by state)", async () => {
    const { claims, calls } = setup(() => json(200, summary({ state: "open" })));
    expect(await claims.reopen(SESSION, "T-2041")).toEqual({ status: "reopened" });
    expect(calls[0]).toMatchObject({
      method: "POST",
      path: "/v1/tickets/T-2041/reopen",
      key: null,
      body: "",
    });
  });

  it("M1: a 200 for a claim that is not open (as it is now, replay by state) is notClosed, not reopened", async () => {
    for (const state of ["to_complete", "resolved", "archived"] as const) {
      const { claims } = setup(() => json(200, summary({ state })));
      expect(await claims.reopen(SESSION, "T-2041")).toEqual({ status: "notClosed" });
    }
  });

  it("S4 M4: a 409 for another reason than archived throws; a 403 is denied", async () => {
    await expect(
      setup(() =>
        json(409, err("STATE_CONFLICT", [{ name: "request", reason: "busy" }])),
      ).claims.reopen(SESSION, "T-2041"),
    ).rejects.toBeInstanceOf(ServerError);
    await expect(
      setup(() => json(409, err("STATE_CONFLICT"))).claims.reopen(SESSION, "T-2041"),
    ).rejects.toBeInstanceOf(ServerError);
    expect(
      await setup(() => json(403, err("ACCESS_DENIED"))).claims.reopen(SESSION, "T-2041"),
    ).toEqual({ status: "denied" });
  });

  it("409 archived is archived, 404 notFound, 401 throws", async () => {
    expect(
      await setup(() =>
        json(409, err("STATE_CONFLICT", [{ name: "status", reason: "archived" }])),
      ).claims.reopen(SESSION, "T-2041"),
    ).toEqual({ status: "archived" });
    expect(await setup(() => json(404, err("NOT_FOUND"))).claims.reopen(SESSION, "T-2041")).toEqual(
      { status: "notFound" },
    );
    await expect(
      setup(() => json(401, err("AUTH_REQUIRED"))).claims.reopen(SESSION, "T-2041"),
    ).rejects.toBeInstanceOf(AuthRequiredError);
  });
});

describe("PRO-01 ESP-06: a company claims on one of its orders", () => {
  const MERCHANT = { ...SESSION, kind: "merchant" } as Session;

  it("without ?commande, never reads the order list (a company may have thousands of orders)", async () => {
    const { calls, claims } = setup(() => json(500, {}));
    const context = await claims.context(MERCHANT, { commande: null, facture: null });
    const none = { invoiceNumber: null, orders: [], selected: null };
    expect(context).toEqual({
      status: "ready",
      ...none,
      reportDelayHours: null,
      answerHours: null,
    });
    expect(calls).toEqual([]);
  });
});

const FILE_ID = "0b6f7f0e-1111-4222-8333-0000000000f1";
const meta = { id: FILE_ID, name: "colis.png", sizeBytes: 3, type: "image/png" };
const wire = { id: FILE_ID, name: "colis.png", content_type: "image/png", size_bytes: 3 } as const;

describe("ESP-06 EX10: api claims adapter, files", () => {
  const picked = new File(["abc"], "colis.png", { type: "image/png" });

  it("uploads one multipart part named file, with its name and the key", async () => {
    const { claims, calls } = setup(() => json(201, wire));
    expect(await claims.uploadAttachment(SESSION, picked, "key-f")).toEqual({
      status: "uploaded",
      attachment: meta,
    });
    expect(calls[0]).toMatchObject({
      method: "POST",
      path: "/v1/ticket-attachments",
      key: "key-f",
    });
    expect(calls[0]!.type).toMatch(/^multipart\/form-data; boundary=/);
    expect(calls[0]!.body.match(/Content-Disposition: form-data/g)).toHaveLength(1);
    expect(calls[0]!.body).toContain('name="file"; filename="colis.png"');
  });

  it("sends a name the proxy's firewall takes (CRS 920120)", async () => {
    const { claims, calls } = setup(() => json(201, wire));
    const own = new File(["abc"], "l'emballage;v=2.png", { type: "image/png" });
    await claims.uploadAttachment(SESSION, own, "k");
    expect(calls[0]!.body).toContain('filename="l’emballage_v_2.png"');
  });

  it("a 403 that is not the contract's ACCESS_DENIED (a firewall) is unavailable", async () => {
    for (const answer of [
      new Response("", { status: 403 }),
      new Response("Forbidden", { status: 403 }),
      json(403, err("INTERNAL_ERROR")),
    ]) {
      expect(await setup(() => answer).claims.uploadAttachment(SESSION, picked, "k")).toEqual({
        status: "unavailable",
      });
    }
  });

  it("maps every refusal", async () => {
    const upload = (status: number, body: unknown) =>
      setup(() => json(status, body)).claims.uploadAttachment(SESSION, picked, "k");
    const onFile = (code: ErrorCode, reason: string) => err(code, [{ name: "file", reason }]);
    const refused = (reason: string) => ({ status: "refused", reason });
    expect(await upload(400, onFile("VALIDATION_FAILED", "tooLarge"))).toEqual(refused("tooLarge"));
    expect(await upload(400, onFile("VALIDATION_FAILED", "badType"))).toEqual(refused("badType"));
    expect(await upload(400, onFile("VALIDATION_FAILED", "pdfRefused"))).toEqual(
      refused("pdfRefused"),
    );
    for (const reason of ["required", "tooMany"]) {
      expect(await upload(400, onFile("VALIDATION_FAILED", reason))).toEqual({
        status: "unavailable",
      });
    }
    expect(await upload(422, onFile("RULE_REFUSED", "infected"))).toEqual(refused("infected"));
    expect(await upload(422, onFile("RULE_REFUSED", "tooManyUnsent"))).toEqual(
      refused("tooManyUnsent"),
    );
    expect(await upload(403, err("ACCESS_DENIED"))).toEqual(refused("accessDenied"));
    expect(await upload(429, err("TOO_MANY_ATTEMPTS"))).toEqual({ status: "wait" });
    for (const status of [409, 500, 503]) {
      expect(await upload(status, err("INTERNAL_ERROR"))).toEqual({ status: "unavailable" });
    }
  });

  it("a proxy's 413 with no JSON body is too large; a cut is unavailable; a 401 throws", async () => {
    expect(
      await setup(
        () => new Response("Request Entity Too Large", { status: 413 }),
      ).claims.uploadAttachment(SESSION, picked, "k"),
    ).toEqual({ status: "refused", reason: "tooLarge" });
    expect(
      await setup(() => Promise.reject(new Error("cut"))).claims.uploadAttachment(
        SESSION,
        picked,
        "k",
      ),
    ).toEqual({ status: "unavailable" });
    await expect(
      setup(() => json(401, err("AUTH_REQUIRED"))).claims.uploadAttachment(SESSION, picked, "k"),
    ).rejects.toBeInstanceOf(AuthRequiredError);
  });

  it("T30: maps the files of each message, staff's included", async () => {
    const { claims } = setup(() =>
      json(
        200,
        detail({ messages: [message(), message({ author: "staff", attachments: [wire] })] }),
      ),
    );
    const result = await claims.get(SESSION, "T-2041");
    if (result.status !== "found") throw new Error("expected found");
    expect(result.claim.messages.map((m) => m.attachments)).toEqual([[], [meta]]);
  });

  it("create and reply send attachment_ids only when there is a file", async () => {
    const created = setup(() => json(201, { ref: "T-2050" }));
    const input = {
      orderCode: CODE,
      category: "damage" as const,
      finding: { foundOn: "2026-12-01", foundTime: null },
      invoiceNumber: null,
      message: "Voir les photos.",
      attachments: [meta],
    };
    await created.claims.create(SESSION, input, "k");
    expect(JSON.parse(created.calls[0]!.body)).toEqual({
      order_code: CODE,
      category: "damage",
      found_on: "2026-12-01",
      message: "Voir les photos.",
      attachment_ids: [FILE_ID],
    });
    const replied = setup(() => json(201, message()));
    await replied.claims.postMessage(
      SESSION,
      "T-2041",
      { message: "Voici.", attachments: [meta] },
      "k",
    );
    expect(JSON.parse(replied.calls[0]!.body)).toEqual({
      message: "Voici.",
      attachment_ids: [FILE_ID],
    });
  });

  it("422 attachmentNotFound is attachmentsExpired on both writes", async () => {
    const gone = () =>
      setup(() =>
        json(422, err("RULE_REFUSED", [{ name: "attachment_ids", reason: "attachmentNotFound" }])),
      );
    const refused = { status: "refused", error: "attachmentsExpired" };
    expect(
      await gone().claims.create(
        SESSION,
        {
          orderCode: CODE,
          category: "damage",
          invoiceNumber: null,
          message: "x",
          attachments: [meta],
        },
        "k",
      ),
    ).toEqual(refused);
    expect(
      await gone().claims.postMessage(
        SESSION,
        "T-2041",
        { message: "x", attachments: [meta] },
        "k",
      ),
    ).toEqual(refused);
  });

  it("opens the bytes of a file", async () => {
    const { claims, calls } = setup(
      () => new Response("abc", { status: 200, headers: { "content-type": "image/png" } }),
    );
    const result = await claims.openAttachment(SESSION, "T-2041", FILE_ID);
    if (result.status !== "ok") throw new Error("expected ok");
    expect(result.file.type).toBe("image/png");
    expect(await result.file.text()).toBe("abc");
    expect(calls[0]).toMatchObject({
      method: "GET",
      path: `/v1/tickets/T-2041/attachments/${FILE_ID}`,
    });
  });

  it("404 is notFound, a 503 or a cut (also half-way) is unavailable, a 401 throws", async () => {
    const open = (respond: () => Response | Promise<Response>) =>
      setup(respond).claims.openAttachment(SESSION, "T-2041", FILE_ID);
    expect(await open(() => json(404, err("NOT_FOUND")))).toEqual({ status: "notFound" });
    expect(await open(() => json(503, err("PROVIDER_UNAVAILABLE")))).toEqual({
      status: "unavailable",
    });
    expect(await open(() => Promise.reject(new Error("cut")))).toEqual({ status: "unavailable" });
    const half = new ReadableStream({
      start(controller) {
        controller.error(new Error("cut"));
      },
    });
    expect(await open(() => new Response(half, { status: 200 }))).toEqual({
      status: "unavailable",
    });
    await expect(open(() => json(401, err("AUTH_REQUIRED")))).rejects.toBeInstanceOf(
      AuthRequiredError,
    );
  });
});

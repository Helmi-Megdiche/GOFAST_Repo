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
  ...over,
});
const detail = (over: Partial<Detail> = {}): Detail => ({
  ...summary(),
  messages: [message(), message({ id: "0b6f7f0e-1111-4222-8333-000000000002", author: "staff" })],
  reopenable_until: null,
  ...over,
});

type Call = { method: string; path: string; search: string; body: string; key: string | null };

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
    };
    calls.push(call);
    return respond(call);
  });
  const claims = createApiClaims(createApiClient({ fetch: fetchImpl, baseUrl: "http://web.test" }));
  return { calls, claims };
}

beforeEach(() => useMemoryStorage());

describe("api claims adapter: capabilities (RV-28)", () => {
  it("has no attachments in L1, and a message over the cap is a client problem", () => {
    const { claims } = setup(() => json(500, {}));
    expect(claims.kind).toBe("api");
    expect(claims.attachmentsAvailable).toBe(false);
    expect(claims.messageProblem("ok")).toBeNull();
    expect(claims.messageProblem("x".repeat(2000))).toBeNull();
    expect(claims.messageProblem("x".repeat(2001))).toBe("tooLong");
  });
});

describe("api claims adapter, list (C06, GET /v1/tickets)", () => {
  it("maps the rows as the API sorts them (state to_complete is toComplete)", async () => {
    const { claims, calls } = setup(() =>
      json(200, [
        summary({ ref: "T-2042", state: "to_complete" }),
        summary({ ref: "T-2041", state: "archived", category: "other" }),
      ]),
    );
    expect(await claims.list(SESSION)).toEqual([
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

  it("a category the web does not know is shown as other, never as a raw key", async () => {
    const { claims } = setup(() => json(200, [summary({ category: "new-kind" })]));
    expect((await claims.list(SESSION))[0]?.category).toBe("other");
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
  it("EX10 T30: maps the thread, the authors and the reopen window; no invoice, no attachment, no order facts", async () => {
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
  const order = (over: Partial<Order> = {}) =>
    ({
      id: "0b6f7f0e-1111-4222-8333-0000000000aa",
      tracking_number: CODE,
      service: "express",
      created_at: "2026-11-30T08:00:00.000Z",
      ...over,
    }) as Order;

  it("an invoice is never hers on the api (invoices stay hidden): notFound, no call", async () => {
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
      message: "  Le colis est abîmé.  ",
    });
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

  it("400 names the field: category, a blank or a bad message", async () => {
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
      error: "messageInvalid",
    });
    expect(await bad("message", "invalid")).toEqual({ status: "refused", error: "messageInvalid" });
  });

  it("409 KEY_REUSED is idempotencyConflict; 401 throws; 403, 5xx and a cut do not read as refused", async () => {
    expect(
      await setup(() => json(409, err("KEY_REUSED"))).claims.create(SESSION, input, "k"),
    ).toEqual({ status: "refused", error: "idempotencyConflict" });
    await expect(
      setup(() => json(401, err("AUTH_REQUIRED"))).claims.create(SESSION, input, "k"),
    ).rejects.toBeInstanceOf(AuthRequiredError);
    await expect(
      setup(() => json(403, err("ACCESS_DENIED"))).claims.create(SESSION, input, "k"),
    ).rejects.toBeInstanceOf(ServerError);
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
    const { claims, calls } = setup(() => json(200, summary()));
    expect(await claims.reopen(SESSION, "T-2041")).toEqual({ status: "reopened" });
    expect(calls[0]).toMatchObject({
      method: "POST",
      path: "/v1/tickets/T-2041/reopen",
      key: null,
      body: "",
    });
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

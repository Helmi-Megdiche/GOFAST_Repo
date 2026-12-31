import { beforeEach, describe, expect, it, vi } from "vitest";
import { useMemoryStorage } from "../storage";
import type { Session } from "../data/session";
import { createApiClient } from "./client";
import { AuthRequiredError, NetworkError, ServerError } from "./errors";
import { createApiWebhooks } from "./webhooks";

/** PRO-07 (P08, EX13): /v1/me/webhooks. Fake fetch, no network. */

const json = (status: number, data: unknown) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const err = (code: string, fields: { name: string; reason: string }[] = []) => ({
  error: { code, message: "x", fields, trace_id: "tr-9" },
});

const SESSION = { accountId: "acc-1", userId: "usr-1" } as unknown as Session;
const ID = "0b6f7f0e-1111-4222-8333-444455550001";
const SECRET = `whsec_${"A".repeat(43)}=`;
const webhook = {
  id: ID,
  mode: "test",
  url: "https://boutique.example/gofast",
  events: ["order.status_changed", "order.weight_price_changed"],
  created_at: "2026-12-01T10:00:00Z",
  last_delivery: { at: "2026-12-02T10:00:00Z", ok: false, status: null },
};
const mapped = {
  id: ID,
  mode: "test",
  url: "https://boutique.example/gofast",
  events: ["order.status_changed", "order.weight_price_changed"],
  createdAt: "2026-12-01T10:00:00Z",
  lastDelivery: { at: "2026-12-02T10:00:00Z", ok: false, status: null },
};
const INPUT = { url: "https://boutique.example/gofast", mode: "test" } as const;

type Call = { method: string; path: string; body: string; cache: string; key: string | null };

function setup(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = vi.fn(async (request: Request) => {
    const call: Call = {
      method: request.method,
      path: new URL(request.url).pathname,
      body: await request.text(),
      cache: request.cache,
      key: request.headers.get("idempotency-key"),
    };
    calls.push(call);
    return respond(call);
  });
  const port = createApiWebhooks(createApiClient({ fetch: fetchImpl, baseUrl: "http://web.test" }));
  return { calls, port };
}

beforeEach(() => useMemoryStorage());

describe("webhooks", () => {
  it("PRO-07 EX13: maps the webhooks and never uses the HTTP cache", async () => {
    const { calls, port } = setup(() => json(200, [webhook]));
    expect(await port.listWebhooks(SESSION)).toEqual([mapped]);
    expect(calls).toMatchObject([{ method: "GET", path: "/v1/me/webhooks", cache: "no-store" }]);
  });

  it("PRO-07 EX13: creates with the contract's body and returns the secret once", async () => {
    const { calls, port } = setup(() => json(201, { webhook, secret: SECRET }));
    expect(await port.createWebhook(SESSION, INPUT)).toEqual({
      status: "ok",
      value: { webhook: mapped, secret: SECRET },
    });
    expect(calls[0]).toMatchObject({ method: "POST", cache: "no-store", key: null });
    expect(JSON.parse(calls[0]!.body)).toEqual(INPUT);
  });

  it("PRO-07 EX13: a lost answer throws and is never sent again", async () => {
    const { calls, port } = setup(() => Promise.reject(new TypeError("cut")));
    await expect(port.createWebhook(SESSION, INPUT)).rejects.toBeInstanceOf(NetworkError);
    expect(calls).toHaveLength(1);
  });

  it("PRO-07 EX13: each refusal is a result; 401 and other failures throw", async () => {
    const make = (status: number, body: unknown) =>
      setup(() => json(status, body)).port.createWebhook(SESSION, INPUT);
    const refused = (reason: string) => err("RULE_REFUSED", [{ name: "url", reason }]);
    for (const reason of ["urlNotAllowed", "alreadyExists", "tooManyWebhooks"]) {
      expect(await make(422, refused(reason))).toEqual({ status: reason });
    }
    // SEC3 R104: a live webhook before the contract is approved.
    expect(
      await make(422, err("RULE_REFUSED", [{ name: "mode", reason: "contractRequired" }])),
    ).toEqual({ status: "contractRequired" });
    expect(await make(400, err("VALIDATION_FAILED", [{ name: "url", reason: "x" }]))).toEqual({
      status: "invalid",
      fields: ["url"],
    });
    expect(await make(403, err("ACCESS_DENIED"))).toEqual({ status: "forbidden" });
    // The firewall's own 403 is plain text: the address is refused, not the admin's right.
    const blocked = setup(() => new Response("Forbidden", { status: 403 })).port;
    expect(await blocked.createWebhook(SESSION, INPUT)).toEqual({ status: "urlNotAllowed" });
    expect(await make(503, err("PROVIDER_UNAVAILABLE"))).toEqual({ status: "unavailable" });
    await expect(make(503, {})).rejects.toBeInstanceOf(ServerError);
    await expect(make(500, err("INTERNAL"))).rejects.toBeInstanceOf(ServerError);
    await expect(make(401, err("AUTH_REQUIRED"))).rejects.toBeInstanceOf(AuthRequiredError);
  });

  it("PRO-07 EX13: deletes by id; a webhook already gone is notFound", async () => {
    const gone = setup(() => new Response(null, { status: 204 }));
    expect(await gone.port.deleteWebhook(SESSION, ID)).toEqual({ status: "ok", value: null });
    expect(gone.calls).toMatchObject([{ method: "DELETE", path: `/v1/me/webhooks/${ID}` }]);
    const missing = setup(() => json(404, err("NOT_FOUND")));
    expect(await missing.port.deleteWebhook(SESSION, ID)).toEqual({ status: "notFound" });
  });
});

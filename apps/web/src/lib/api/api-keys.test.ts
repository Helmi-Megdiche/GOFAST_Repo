import { beforeEach, describe, expect, it, vi } from "vitest";
import { useMemoryStorage } from "../storage";
import type { Session } from "../data/session";
import { createApiApiKeys } from "./api-keys";
import { createApiClient } from "./client";
import { AuthRequiredError, NetworkError, ServerError } from "./errors";

/** PRO-07 (P08): /v1/me/api-keys and /v1/me/test-orders. Fake fetch, no network. */

const json = (status: number, data: unknown) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const err = (code: string, fields: { name: string; reason: string }[] = []) => ({
  error: { code, message: "x", fields, trace_id: "tr-9" },
});

const SESSION = { accountId: "acc-1", userId: "usr-1" } as unknown as Session;
const ID = "0b6f7f0e-1111-4222-8333-444455550001";
const SECRET = `fg_test_${"a1".repeat(32)}`;
const key = {
  id: ID,
  name: "Boutique",
  mode: "test",
  last4: "a1a1",
  created_at: "2026-12-01T10:00:00Z",
  last_used_at: null,
  revoked_at: null,
};
const mapped = {
  id: ID,
  name: "Boutique",
  mode: "test",
  last4: "a1a1",
  createdAt: "2026-12-01T10:00:00Z",
  lastUsedAt: null,
  revokedAt: null,
};
const INPUT = { name: "Boutique", mode: "test" } as const;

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
  const port = createApiApiKeys(createApiClient({ fetch: fetchImpl, baseUrl: "http://web.test" }));
  return { calls, port };
}

beforeEach(() => useMemoryStorage());

describe("API keys", () => {
  it("PRO-07: maps the keys and never uses the HTTP cache", async () => {
    const { calls, port } = setup(() => json(200, [key]));
    expect(await port.listKeys(SESSION)).toEqual([mapped]);
    expect(calls).toMatchObject([{ method: "GET", path: "/v1/me/api-keys", cache: "no-store" }]);
  });

  it("PRO-07: creates with the contract's body, no Idempotency-Key, and returns the key once", async () => {
    const { calls, port } = setup(() => json(201, { key, secret: SECRET }));
    expect(await port.createKey(SESSION, INPUT)).toEqual({
      status: "ok",
      value: { key: mapped, secret: SECRET },
    });
    expect(calls[0]).toMatchObject({ method: "POST", cache: "no-store", key: null });
    expect(JSON.parse(calls[0]!.body)).toEqual(INPUT);
  });

  it("PRO-07: a lost answer throws and is never sent again", async () => {
    const { calls, port } = setup(() => Promise.reject(new TypeError("cut")));
    await expect(port.createKey(SESSION, INPUT)).rejects.toBeInstanceOf(NetworkError);
    expect(calls).toHaveLength(1);
  });

  it("SEC3 R104 PRO-07: a live key before the contract is approved is a result", async () => {
    const { port } = setup(() =>
      json(422, err("RULE_REFUSED", [{ name: "mode", reason: "contractRequired" }])),
    );
    const answer = await port.createKey(SESSION, { name: "Boutique", mode: "live" });
    expect(answer).toEqual({ status: "contractRequired" });
  });

  it("PRO-07: 400, 403, 404 and tooManyKeys are results; 401 and 500 throw", async () => {
    const reply = (status: number, body: unknown) => setup(() => json(status, body)).port;
    expect(
      await reply(400, err("VALIDATION_FAILED", [{ name: "name", reason: "tooLong" }])).createKey(
        SESSION,
        INPUT,
      ),
    ).toEqual({ status: "invalid", fields: ["name"] });
    expect(await reply(403, err("ACCESS_DENIED")).createKey(SESSION, INPUT)).toEqual({
      status: "forbidden",
    });
    expect(await reply(404, err("NOT_FOUND")).revokeKey(SESSION, ID)).toEqual({
      status: "notFound",
    });
    expect(
      await reply(422, err("RULE_REFUSED", [{ name: "name", reason: "tooManyKeys" }])).createKey(
        SESSION,
        INPUT,
      ),
    ).toEqual({ status: "tooManyKeys" });
    await expect(reply(401, err("AUTH_REQUIRED")).listKeys(SESSION)).rejects.toBeInstanceOf(
      AuthRequiredError,
    );
    await expect(reply(500, err("INTERNAL")).createKey(SESSION, INPUT)).rejects.toBeInstanceOf(
      ServerError,
    );
  });

  it("PRO-07: revokes by id", async () => {
    const { calls, port } = setup(() => new Response(null, { status: 204 }));
    expect(await port.revokeKey(SESSION, ID)).toEqual({ status: "ok", value: null });
    expect(calls).toMatchObject([{ method: "DELETE", path: `/v1/me/api-keys/${ID}` }]);
  });

  it("PRO-07: maps the test orders", async () => {
    const { port } = setup(() =>
      json(200, [
        {
          id: ID,
          tracking_number: "TEST-9QK2M4XA",
          recipient_name: "Amel Ben Salah",
          total_millimes: 8000,
          created_at: "2026-12-01T10:00:00Z",
        },
      ]),
    );
    expect(await port.listTestOrders(SESSION)).toEqual([
      {
        id: ID,
        trackingNumber: "TEST-9QK2M4XA",
        recipientName: "Amel Ben Salah",
        totalMillimes: 8000,
        createdAt: "2026-12-01T10:00:00Z",
      },
    ]);
  });
});

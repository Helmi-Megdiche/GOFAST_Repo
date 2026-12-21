import { beforeEach, describe, expect, it, vi } from "vitest";
import { useMemoryStorage } from "../storage";
import type { Session } from "../data/session";
import { AuthRequiredError, NetworkError, ServerError } from "./errors";
import { createApiClient } from "./client";
import { createApiMerchant } from "./team";

/** MER6 (PRO-01, PRO-03, EX12): /v1/me/team and /v1/me/pickup-points. Fake fetch, no network. */

const json = (status: number, data: unknown) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const err = (code: string, fields: { name: string; reason: string }[] = []) => ({
  error: { code, message: "x", fields, trace_id: "tr-9" },
});

const SESSION = { accountId: "acc-1", userId: "usr-1" } as unknown as Session;
const ID = "0b6f7f0e-1111-4222-8333-444455550001";

const member = {
  account_id: ID,
  name: "Malek R.",
  phone: "+21620111222",
  email: "malek@example.tn",
  role: "user",
  password_set: false,
  joined_at: "2026-12-01T10:00:00Z",
};
const point = { id: ID, label: "Dépôt", text: "5 Rue des Entrepreneurs", landmark: "Portail" };
const INVITE = {
  name: "Malek R.",
  phone: "+21620111222",
  email: null,
  role: "user",
} as const;
const INPUT = { label: "Dépôt", text: "5 Rue des Entrepreneurs", landmark: "Portail" };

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
  const port = createApiMerchant(createApiClient({ fetch: fetchImpl, baseUrl: "http://web.test" }));
  return { calls, port };
}

beforeEach(() => useMemoryStorage());

describe("team", () => {
  it("PRO-01: maps the members and never uses the HTTP cache", async () => {
    const { calls, port } = setup(() => json(200, [member]));
    expect(await port.listMembers(SESSION)).toEqual([
      {
        accountId: ID,
        name: "Malek R.",
        phone: "+21620111222",
        email: "malek@example.tn",
        role: "user",
        passwordSet: false,
        joinedAt: "2026-12-01T10:00:00Z",
      },
    ]);
    expect(calls).toMatchObject([{ method: "GET", path: "/v1/me/team", cache: "no-store" }]);
  });

  it("PRO-01: invites with the Idempotency-Key and the body of the contract", async () => {
    const { calls, port } = setup(() => json(201, member));
    expect((await port.inviteMember(SESSION, INVITE, ID)).status).toBe("ok");
    expect(calls[0]).toMatchObject({ method: "POST", path: "/v1/me/team", key: ID });
    expect(JSON.parse(calls[0]!.body)).toEqual(INVITE);
  });

  it("PRO-01 R101: 422 gives the taken fields; 409 KEY_REUSED is keyReused", async () => {
    const taken = setup(() =>
      json(
        422,
        err("RULE_REFUSED", [
          { name: "phone", reason: "phoneTaken" },
          { name: "email", reason: "emailTaken" },
        ]),
      ),
    );
    expect(await taken.port.inviteMember(SESSION, INVITE, ID)).toEqual({
      status: "taken",
      fields: ["phone", "email"],
    });
    const reused = setup(() => json(409, err("KEY_REUSED")));
    expect(await reused.port.inviteMember(SESSION, INVITE, ID)).toEqual({ status: "keyReused" });
  });

  it("PRO-01: 429 on an invite is tooMany", async () => {
    const { port } = setup(() => json(429, err("TOO_MANY_ATTEMPTS")));
    expect(await port.inviteMember(SESSION, INVITE, ID)).toEqual({ status: "tooMany" });
  });

  it("EX12: PATCH and DELETE map lastAdmin, 403, 404 and 204", async () => {
    const last = json.bind(
      null,
      409,
      err("STATE_CONFLICT", [{ name: "role", reason: "lastAdmin" }]),
    );
    const patch = setup(() => last());
    expect(await patch.port.changeRole(SESSION, ID, "user")).toEqual({ status: "lastAdmin" });
    expect(patch.calls[0]).toMatchObject({ method: "PATCH", path: `/v1/me/team/${ID}` });
    expect(JSON.parse(patch.calls[0]!.body)).toEqual({ role: "user" });
    expect(await setup(() => last()).port.removeMember(SESSION, ID)).toEqual({
      status: "lastAdmin",
    });
    const removed = setup(() => new Response(null, { status: 204 }));
    expect(await removed.port.removeMember(SESSION, ID)).toEqual({ status: "ok", value: null });
    expect(removed.calls[0]).toMatchObject({ method: "DELETE", path: `/v1/me/team/${ID}` });
    expect(
      await setup(() => json(403, err("ACCESS_DENIED"))).port.removeMember(SESSION, ID),
    ).toEqual({ status: "forbidden" });
    expect(
      await setup(() => json(404, err("NOT_FOUND"))).port.changeRole(SESSION, ID, "admin"),
    ).toEqual({ status: "notFound" });
  });

  it("401 throws AuthRequiredError, 500 ServerError, a cut NetworkError", async () => {
    await expect(
      setup(() => json(401, err("AUTH_REQUIRED"))).port.listMembers(SESSION),
    ).rejects.toBeInstanceOf(AuthRequiredError);
    await expect(
      setup(() => json(500, err("INTERNAL_ERROR"))).port.inviteMember(SESSION, INVITE, ID),
    ).rejects.toBeInstanceOf(ServerError);
    await expect(
      setup(() => Promise.reject(new TypeError("cut"))).port.listPoints(SESSION),
    ).rejects.toBeInstanceOf(NetworkError);
  });
});

describe("pickup points", () => {
  it("PRO-03: list, create, update and delete use the four routes", async () => {
    const { calls, port } = setup((c) => {
      if (c.method === "GET") return json(200, [point]);
      if (c.method === "DELETE") return new Response(null, { status: 204 });
      return json(c.method === "POST" ? 201 : 200, point);
    });
    expect(await port.listPoints(SESSION)).toEqual([point]);
    expect((await port.createPoint(SESSION, INPUT)).status).toBe("ok");
    expect((await port.updatePoint(SESSION, ID, INPUT)).status).toBe("ok");
    expect((await port.deletePoint(SESSION, ID)).status).toBe("ok");
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /v1/me/pickup-points",
      "POST /v1/me/pickup-points",
      `PATCH /v1/me/pickup-points/${ID}`,
      `DELETE /v1/me/pickup-points/${ID}`,
    ]);
    expect(JSON.parse(calls[1]!.body)).toEqual(INPUT);
    expect(calls[0]!.cache).toBe("no-store");
  });

  it("EX12: 400 names the fields, 403 is forbidden", async () => {
    expect(
      await setup(() =>
        json(400, err("VALIDATION_FAILED", [{ name: "label", reason: "maxLength" }])),
      ).port.createPoint(SESSION, INPUT),
    ).toEqual({ status: "invalid", fields: ["label"] });
    expect(
      await setup(() => json(403, err("ACCESS_DENIED"))).port.deletePoint(SESSION, ID),
    ).toEqual({ status: "forbidden" });
  });
});

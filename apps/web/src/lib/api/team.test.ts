import { beforeEach, describe, expect, it, vi } from "vitest";
import { useMemoryStorage } from "../storage";
import { getSession, setSession, type Session } from "../data/session";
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
  status: "invited",
  name: "Malek R.",
  phone: "+21620111222",
  email: "malek@example.tn",
  role: "user",
  password_set: false,
  joined_at: "2026-12-01T10:00:00Z",
  expires_at: "2026-12-08T10:00:00Z",
};
const point = {
  id: ID,
  label: "Dépôt",
  text: "5 Rue des Entrepreneurs",
  landmark: "Portail",
  pin: null,
  is_default: false,
};
/** The point as the screens see it. */
const shown = { id: ID, label: point.label, text: point.text, landmark: point.landmark, pin: null };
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
        status: "invited",
        name: "Malek R.",
        phone: "+21620111222",
        email: "malek@example.tn",
        role: "user",
        joinedAt: "2026-12-01T10:00:00Z",
        expiresAt: "2026-12-08T10:00:00Z",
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

  it("SEC2 PRO-01 R101: 422 says a member or a live invitation; 409 KEY_REUSED is keyReused", async () => {
    for (const [reason, status] of [
      ["phoneTaken", "taken"],
      ["alreadyInvited", "alreadyInvited"],
    ] as const) {
      const refused = setup(() => json(422, err("RULE_REFUSED", [{ name: "phone", reason }])));
      expect(await refused.port.inviteMember(SESSION, INVITE, ID)).toEqual({ status });
    }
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
    expect(await port.listPoints(SESSION)).toEqual([{ ...shown, isDefault: false }]);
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

const company = {
  id: ID,
  legal_name: "Boutique Test SARL",
  tax_number: null,
  billing_address: null,
  status: "active",
  created_at: "2025-03-01T10:00:00Z",
};
const contract = (status: "draft" | "approved") => ({
  id: ID,
  company_id: ID,
  company_name: "Boutique Test SARL",
  status,
  credit_limit_millimes: 1_000_000,
  payment_terms_days: 30,
  cod_cycle: "weekly",
  created_by: ID,
  created_at: "2025-04-01T10:00:00Z",
  approved_by: status === "approved" ? ID : null,
  approved_at: status === "approved" ? "2025-04-02T10:00:00Z" : null,
  ended_at: null,
});
const contracts = (rows: unknown[]) => json(200, { items: rows, next_cursor: null });

describe("company", () => {
  it("PRO-01: reads the company of the session, never from the HTTP cache", async () => {
    const { calls, port } = setup(() => json(200, company));
    expect(await port.getCompany(SESSION)).toEqual({
      legalName: "Boutique Test SARL",
      taxNumber: null,
      billingAddress: null,
      createdAt: "2025-03-01T10:00:00Z",
    });
    expect(calls).toMatchObject([{ method: "GET", path: "/v1/me/company", cache: "no-store" }]);
  });

  it("PRO-01 FIN-01: updates only what is given, null removing a value, and answers the company", async () => {
    const { calls, port } = setup(() =>
      json(200, { ...company, billing_address: "5 rue Exemple, Tunis" }),
    );
    expect(
      await port.updateCompany(SESSION, {
        billingAddress: "5 rue Exemple, Tunis",
        taxNumber: null,
      }),
    ).toEqual({
      status: "ok",
      value: {
        legalName: "Boutique Test SARL",
        taxNumber: null,
        billingAddress: "5 rue Exemple, Tunis",
        createdAt: "2025-03-01T10:00:00Z",
      },
    });
    expect(calls).toMatchObject([{ method: "PATCH", path: "/v1/me/company", cache: "no-store" }]);
    expect(JSON.parse(calls[0]!.body)).toEqual({
      tax_number: null,
      billing_address: "5 rue Exemple, Tunis",
    });

    const one = setup(() => json(200, company));
    await one.port.updateCompany(SESSION, { taxNumber: "1234567A" });
    expect(JSON.parse(one.calls[0]!.body)).toEqual({ tax_number: "1234567A" });
  });

  it("PRO-01 EX12: 400 names the field, 403 forbidden, 409 closed; a 500 is thrown", async () => {
    const answer = (status: number, body: unknown) =>
      setup(() => json(status, body)).port.updateCompany(SESSION, { taxNumber: "1" });
    expect(
      await answer(400, err("VALIDATION_FAILED", [{ name: "tax_number", reason: "invalid" }])),
    ).toEqual({ status: "invalid", fields: ["tax_number"] });
    expect(await answer(403, err("ACCESS_DENIED"))).toEqual({ status: "forbidden" });
    expect(await answer(409, err("STATE_CONFLICT", [{ name: "id", reason: "closed" }]))).toEqual({
      status: "closed",
    });
    await expect(answer(500, err("INTERNAL_ERROR"))).rejects.toThrow(ServerError);
  });

  it("PRO-01 R104: the approved contract gives its terms, and no draft is asked for", async () => {
    const { calls, port } = setup(() => contracts([contract("approved")]));
    expect(await port.getContract(SESSION)).toEqual({
      state: "approved",
      creditLimitMillimes: 1_000_000,
      paymentTermsDays: 30,
      approvedAt: "2025-04-02T10:00:00Z",
    });
    expect(calls).toMatchObject([{ method: "GET", path: "/v1/contracts", cache: "no-store" }]);
    expect(calls).toHaveLength(1);
  });

  it('PRO-01 R104: a draft is only "pending", none of its terms are kept; no contract is "none"', async () => {
    const asked: (string | null)[] = [];
    const drafted = createApiMerchant(
      createApiClient({
        baseUrl: "http://web.test",
        fetch: vi.fn(async (request: Request) => {
          const status = new URL(request.url).searchParams.get("status");
          asked.push(status);
          return contracts(status === "draft" ? [contract("draft")] : []);
        }),
      }),
    );
    expect(await drafted.getContract(SESSION)).toEqual({ state: "pending" });
    expect(asked).toEqual(["approved", "draft"]);
    const empty = setup(() => contracts([]));
    expect(await empty.port.getContract(SESSION)).toEqual({ state: "none" });
  });

  it("EX12 H5 R104: accountAllowed asks /v1/me only, never the HTTP cache, and never the contracts", async () => {
    for (const [state, allowed] of [
      ["validated", true],
      ["pending", false],
      [null, false],
    ] as const) {
      const { calls, port } = setup(() =>
        json(200, { user_id: "usr-1", account_id: "acc-1", contract: state }),
      );
      expect(await port.accountAllowed(SESSION)).toBe(allowed);
      expect(calls).toMatchObject([{ method: "GET", path: "/v1/me", cache: "no-store" }]);
      expect(calls).toHaveLength(1);
    }
  });

  it("R104: accountAllowed writes the state it was told in the session copy", async () => {
    vi.stubGlobal("window", { dispatchEvent: () => true });
    setSession({
      ...SESSION,
      kind: "merchant",
      role: "user",
      contract: "pending",
      phoneVerified: true,
      maskedPhone: "",
    });
    const { port } = setup(() =>
      json(200, { user_id: "usr-1", account_id: "acc-1", contract: "validated" }),
    );
    await port.accountAllowed(SESSION);
    expect(getSession()?.contract).toBe("validated");
    vi.unstubAllGlobals();
  });

  it("R104: accountAllowed throws AuthRequiredError on a 401 and ServerError on a 500", async () => {
    const out = setup(() => json(401, err("AUTH_REQUIRED")));
    await expect(out.port.accountAllowed(SESSION)).rejects.toBeInstanceOf(AuthRequiredError);
    const broken = setup(() => json(500, err("INTERNAL")));
    await expect(broken.port.accountAllowed(SESSION)).rejects.toBeInstanceOf(ServerError);
  });

  it("PRO-01: 401 asks to sign in; a 500 is a ServerError with the trace id", async () => {
    const out = setup(() => json(401, err("AUTH_REQUIRED")));
    await expect(out.port.getCompany(SESSION)).rejects.toBeInstanceOf(AuthRequiredError);
    const broken = setup(() => json(500, err("INTERNAL")));
    await expect(broken.port.getContract(SESSION)).rejects.toBeInstanceOf(ServerError);
  });
});

describe("default pickup point", () => {
  it("EX12 PRO-03: posts to the point's default route and maps the refusals", async () => {
    const { calls, port } = setup(() => new Response(null, { status: 204 }));
    expect(await port.setDefaultPoint(SESSION, ID)).toEqual({ status: "ok", value: null });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `POST /v1/me/pickup-points/${ID}/default`,
    ]);
    for (const [status, code, answer] of [
      [403, "ACCESS_DENIED", "forbidden"],
      [404, "NOT_FOUND", "notFound"],
    ] as const) {
      const refused = setup(() => json(status, err(code))).port;
      expect((await refused.setDefaultPoint(SESSION, ID)).status).toBe(answer);
    }
  });

  it("PRO-03: reads is_default", async () => {
    const { port } = setup(() => json(200, [{ ...point, is_default: true }]));
    expect(await port.listPoints(SESSION)).toEqual([{ ...shown, isDefault: true }]);
  });
});

describe("pickup point pin", () => {
  it("PRO-03 CMD-02: sends the pin on create and update, null to drop it, nothing when omitted", async () => {
    const pin = { x: 10.1805, y: 36.7988 };
    const { calls, port } = setup(() => json(200, { ...point, pin }));
    await port.createPoint(SESSION, { ...INPUT, pin });
    await port.updatePoint(SESSION, ID, { ...INPUT, pin: null });
    await port.updatePoint(SESSION, ID, INPUT);
    expect(calls.map((call) => JSON.parse(call.body))).toEqual([
      { ...INPUT, pin },
      { ...INPUT, pin: null },
      INPUT,
    ]);
    expect((await port.createPoint(SESSION, INPUT)).status).toBe("ok");
  });
});

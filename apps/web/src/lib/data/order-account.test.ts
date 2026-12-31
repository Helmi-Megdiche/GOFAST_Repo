import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApiClient } from "../api/client";
import { createApiOrderAccount } from "../api/order-account";
import { useMemoryStorage } from "../storage";
import { findById, sessionFor } from "./accounts";
import { orderAccountPort } from "./index";
import { createMockOrderAccount } from "./mock-adapters";
import { hasSessionCopy, setSession } from "./session";

// GH-125: the three account reads of the order flow, behind a port selected by `auth`.

const PHONE = "+21620123456";

const me = (over: Record<string, unknown> = {}) => ({
  account_id: "acc-1",
  user_id: "acc-1",
  kind: "customer",
  role: null,
  contract: null,
  phone_verified: true,
  email_verified: false,
  password_set: true,
  name: "Amel Test",
  phone: PHONE,
  email: null,
  google: false,
  locale: "fr",
  notifications: {},
  suspended: false,
  ...over,
});

const json = (status: number, data: unknown) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

function setup(respond: () => Promise<Response> | Response) {
  const fetchImpl = vi.fn(async (_request: Request) => respond());
  const client = createApiClient({
    fetch: fetchImpl,
    baseUrl: "http://web.test",
    clearSessionOn401: true,
  });
  return { fetchImpl, port: createApiOrderAccount(client) };
}

/** The mock "server" seeded the way its readers read it: the session copy plus the fixture account. */
function seedMockSession(id: string) {
  setSession(sessionFor(findById(id)!));
}

let store: Map<string, string>;
beforeEach(() => {
  store = useMemoryStorage();
});

describe("the selector (GH-125)", () => {
  it("is the api adapter when auth is on the flag, the mock otherwise", () => {
    expect(orderAccountPort("").kind).toBe("mock");
    expect(orderAccountPort("").kind).toBe("mock");
    expect(orderAccountPort("auth,orders,pricing").kind).toBe("api");
  });
});

describe("api order account: phoneState", () => {
  it("asks GET /v1/me every time, never a stored answer", async () => {
    let verified = true;
    const { fetchImpl, port } = setup(() => json(200, me({ phone_verified: verified })));
    await expect(port.phoneState("20 123 456")).resolves.toBe("verified");
    verified = false;
    await expect(port.phoneState("20 123 456")).resolves.toBe("needsCode");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const request = fetchImpl.mock.calls[0]![0];
    expect([request.method, new URL(request.url).pathname]).toEqual(["GET", "/v1/me"]);
  });

  // RV-12: phone_verified alone never skips the code. The full number must match.
  it.each([
    ["a masked phone", "+216 ** *** 456", "20 123 456"],
    ["a partly masked phone", "+21620***456", "20 123 456"],
    ["another phone with the same end", "+21621999456", "20 123 456"],
    ["no phone on the account", null, "20 123 456"],
    ["no phone on either side", null, "abc"],
  ])("phone_verified true with %s needs a code", async (_label, accountPhone, draftPhone) => {
    const { port } = setup(() => json(200, me({ phone: accountPhone })));
    await expect(port.phoneState(draftPhone)).resolves.toBe("needsCode");
  });

  it("CMD-03: 401 with no session copy is a guest, who needs a code", async () => {
    const { port } = setup(() => json(401, { error: { code: "AUTH_REQUIRED" } }));
    await expect(port.phoneState(PHONE)).resolves.toBe("needsCode");
  });

  it("GH-143: 401 ending a session is signed out, though the 401 drops the copy", async () => {
    seedMockSession("acc-customer");
    const { port } = setup(() => json(401, { error: { code: "AUTH_REQUIRED" } }));
    await expect(port.phoneState(PHONE)).resolves.toBe("signedOut");
    expect(hasSessionCopy()).toBe(false);
  });

  it.each([403, 429, 500, 503])("%i is unavailable, not an answer", async (status) => {
    const { port } = setup(() => json(status, { error: { code: "X" } }));
    await expect(port.phoneState(PHONE)).resolves.toBe("unavailable");
  });

  it("a network cut is unavailable", async () => {
    const { port } = setup(() => {
      throw new TypeError("fetch failed");
    });
    await expect(port.phoneState(PHONE)).resolves.toBe("unavailable");
  });
});

describe("R605 api order account: the return balance", () => {
  const balance = { return_balance_millimes: 5000, amount_due_millimes: 25000 };

  it("R605 a private customer reads GET /v1/me/balance and gets the return balance, not the total", async () => {
    seedMockSession("acc-customer");
    const { fetchImpl, port } = setup(() => json(200, balance));
    await expect(port.returnBalanceMillimes("acc-customer")).resolves.toBe(5000);
    await port.returnBalanceMillimes("acc-customer");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const request = fetchImpl.mock.calls[0]![0];
    expect([request.method, new URL(request.url).pathname]).toEqual(["GET", "/v1/me/balance"]);
  });

  it.each([401, 403, 500])("R605 %i gives null, not an amount", async (status) => {
    seedMockSession("acc-customer");
    const { port } = setup(() => json(status, { error: { code: "X" } }));
    await expect(port.returnBalanceMillimes("acc-customer")).resolves.toBeNull();
  });

  it("R605 a network cut gives null", async () => {
    seedMockSession("acc-customer");
    const { port } = setup(() => {
      throw new TypeError("fetch failed");
    });
    await expect(port.returnBalanceMillimes("acc-customer")).resolves.toBeNull();
  });

  it("R605 a guest and a merchant send no request", async () => {
    const { fetchImpl, port } = setup(() => json(200, balance));
    await expect(port.returnBalanceMillimes(null)).resolves.toBeNull();
    seedMockSession("acc-merchant-validated");
    await expect(port.returnBalanceMillimes("acc-merchant-validated")).resolves.toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("BO-10 BOR8 order account: suspended, an early notice only", () => {
  it("BO-10 reads GET /v1/me every time", async () => {
    seedMockSession("acc-customer");
    let suspended = true;
    const { fetchImpl, port } = setup(() => json(200, me({ suspended })));
    await expect(port.suspended()).resolves.toBe(true);
    suspended = false;
    await expect(port.suspended()).resolves.toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const request = fetchImpl.mock.calls[0]![0];
    expect([request.method, new URL(request.url).pathname]).toEqual(["GET", "/v1/me"]);
  });

  it("BO-10 a guest (no session copy) sends no request", async () => {
    const { fetchImpl, port } = setup(() => json(200, me({ suspended: true })));
    await expect(port.suspended()).resolves.toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([401, 403, 500])("BO-10 %i is not a suspension", async (status) => {
    seedMockSession("acc-customer");
    const { port } = setup(() => json(status, { error: { code: "X" } }));
    await expect(port.suspended()).resolves.toBe(false);
  });

  it("BO-10 a network cut is not a suspension", async () => {
    seedMockSession("acc-customer");
    const { port } = setup(() => {
      throw new TypeError("fetch failed");
    });
    await expect(port.suspended()).resolves.toBe(false);
  });

  // The page's own read is what ends the session (GH-143): if this one did, it would say "guest".
  it("BO-10 GH-143: a 401 on the notice keeps the session copy for the page's own read", async () => {
    vi.stubEnv("API_ORIGIN", "http://web.test");
    vi.stubEnv("NEXT_PUBLIC_API_DOMAINS", "auth,orders,pricing");
    vi.stubGlobal("fetch", async () => json(401, { error: { code: "AUTH_REQUIRED" } }));
    seedMockSession("acc-customer");
    const port = orderAccountPort("auth,orders,pricing");
    await expect(port.suspended()).resolves.toBe(false);
    expect(hasSessionCopy()).toBe(true);
    await expect(port.phoneState(PHONE)).resolves.toBe("signedOut");
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("BO-10 the mock never says suspended", async () => {
    seedMockSession("acc-customer");
    await expect(createMockOrderAccount().suspended()).resolves.toBe(false);
  });
});

describe("api order account: nothing from the mock tables (RV-28, RV-30)", () => {
  it("a verified mock account does not skip the code", async () => {
    seedMockSession("acc-customer");
    const { port } = setup(() => json(200, me({ phone_verified: false, phone: "+21698000001" })));
    await expect(port.phoneState("+21698000001")).resolves.toBe("needsCode");
  });

  it("the mock return balance is never read", async () => {
    seedMockSession("acc-customer-return-due");
    const { port } = setup(() => json(200, { return_balance_millimes: 0, amount_due_millimes: 0 }));
    await expect(port.returnBalanceMillimes("acc-customer-return-due")).resolves.toBe(0);
  });

  it("claimPhone answers ok for a phone the mock gives to somebody else, and writes nothing", () => {
    const { port, fetchImpl } = setup(() => json(200, me()));
    const before = [...store.entries()];
    expect(port.claimPhone({ name: "Amel Test", phone: "+21698000001" })).toBe("ok");
    expect([...store.entries()]).toEqual(before);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("mock order account: behaviour unchanged", () => {
  it("reads the accounts store: verified, balance, and a guest needs a code", async () => {
    const port = createMockOrderAccount();
    await expect(port.phoneState("+21698000001")).resolves.toBe("needsCode");
    seedMockSession("acc-customer-return-due");
    await expect(port.phoneState("98 000 005")).resolves.toBe("verified");
    await expect(port.phoneState("98 000 001")).resolves.toBe("needsCode");
    await expect(port.returnBalanceMillimes("acc-customer-return-due")).resolves.toBe(7000);
    expect(port.claimPhone({ name: "Amel Test", phone: "+21698000001" })).toBe("accountExists");
  });
});

import { describe, expect, it } from "vitest";
import { API_DOMAINS, apiDomains, usesApi } from "./domains";

describe("API domain flag (#20)", () => {
  it("empty or unset means everything stays on the mock", () => {
    expect(apiDomains(undefined)).toEqual([]);
    expect(apiDomains("")).toEqual([]);
    expect(apiDomains(" , ")).toEqual([]);
    for (const name of API_DOMAINS) expect(usesApi(name, "")).toBe(false);
  });

  it("switches only the domains listed", () => {
    for (const name of ["auth", "orders", "pricing"] as const)
      expect(usesApi(name, "auth,orders,pricing")).toBe(true);
    expect(usesApi("account", "auth,orders,pricing")).toBe(false);
    expect(usesApi("account", "auth,orders,pricing,account")).toBe(true);
  });

  it("accepts spaces, repeats and several names", () => {
    expect(apiDomains(" auth, orders ,auth,pricing")).toEqual(["auth", "orders", "pricing"]);
  });

  // GH-125: the mock order code would write mock accounts beside a real session, and the api orders
  // would answer 401 for ever to a mock session. GH-158: api orders with mock prices send a quote
  // the API does not know, and mock orders cannot take an API quote.
  it.each(["auth", "orders", "pricing", "auth,orders", "auth,pricing", "orders,pricing"])(
    "refuses %s: auth, orders and pricing go together",
    (flag) => {
      expect(() => apiDomains(flag)).toThrow(/auth, orders and pricing go together/);
    },
  );

  it("refuses account without auth: the profile needs a real session", () => {
    expect(() => apiDomains("account")).toThrow(/account needs auth/);
    expect(apiDomains("auth,orders,pricing,account")).toEqual([
      "auth",
      "orders",
      "pricing",
      "account",
    ]);
  });

  it("fails on a name it does not know (a typo must not silently stay on the mock)", () => {
    expect(() => apiDomains("pricing,ordres")).toThrow(/ordres/);
  });
});

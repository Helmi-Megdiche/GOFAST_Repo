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
    expect(usesApi("auth", "auth,orders")).toBe(true);
    expect(usesApi("orders", "auth,orders")).toBe(true);
    expect(usesApi("pricing", "auth,orders")).toBe(false);
    expect(usesApi("account", "auth,orders")).toBe(false);
    expect(usesApi("pricing", "pricing")).toBe(true);
    expect(usesApi("auth", "pricing")).toBe(false);
  });

  it("accepts spaces, repeats and several names", () => {
    expect(apiDomains(" auth, orders ,auth")).toEqual(["auth", "orders"]);
  });

  // GH-125: the mock order code would write mock accounts beside a real session, and the api orders
  // would answer 401 for ever to a mock session.
  it("refuses auth without orders", () => {
    expect(() => apiDomains("auth")).toThrow(/auth and orders go together/);
    expect(() => apiDomains("auth,pricing")).toThrow(/auth and orders go together/);
  });

  it("refuses orders without auth", () => {
    expect(() => apiDomains("orders")).toThrow(/auth and orders go together/);
    expect(() => apiDomains("orders,pricing")).toThrow(/auth and orders go together/);
  });

  it("refuses account without auth: the profile needs a real session", () => {
    expect(() => apiDomains("account")).toThrow(/account needs auth/);
    expect(apiDomains("auth,orders,account")).toEqual(["auth", "orders", "account"]);
  });

  it("fails on a name it does not know (a typo must not silently stay on the mock)", () => {
    expect(() => apiDomains("pricing,ordres")).toThrow(/ordres/);
  });
});

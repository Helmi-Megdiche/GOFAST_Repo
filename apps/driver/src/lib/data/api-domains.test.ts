import { describe, expect, it } from "vitest";
import { API_DOMAINS, apiDomains, usesApi } from "./api-domains";

describe("VITE_FG_DRIVER API domains switch", () => {
  it("only auth is known for now", () => {
    expect([...API_DOMAINS]).toEqual(["auth"]);
  });

  it("empty or unset means everything stays on the mock", () => {
    expect(apiDomains(undefined)).toEqual([]);
    expect(apiDomains("")).toEqual([]);
    expect(apiDomains(" , ")).toEqual([]);
    expect(usesApi("auth", "")).toBe(false);
    expect(usesApi("auth", undefined)).toBe(false);
  });

  it("parses a comma list, trims and removes duplicates", () => {
    expect(apiDomains("auth")).toEqual(["auth"]);
    expect(apiDomains(" auth , auth ")).toEqual(["auth"]);
    expect(usesApi("auth", "auth")).toBe(true);
  });

  it("an unknown name throws, so a typo cannot leave a domain on the mock", () => {
    expect(() => apiDomains("auth,duty")).toThrow(/unknown domain duty/);
    expect(() => apiDomains("missions")).toThrow(/VITE_FG_API_DOMAINS/);
  });

  it("the build flag is empty in tests: the mock is the default", () => {
    expect(usesApi("auth")).toBe(false);
  });
});

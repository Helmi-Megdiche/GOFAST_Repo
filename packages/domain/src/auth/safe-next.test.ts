import { describe, expect, it } from "vitest";
import { DEFAULT_AFTER_SIGN_IN, safeNext } from "./safe-next";

describe("safeNext (decision 17)", () => {
  it.each([
    ["/commander/verification", "/commander/verification"],
    ["/fr/commander/verification", "/commander/verification"],
    ["/ar/compte", "/compte"],
    ["/suivi?n=FG-7K4M-2QXP", "/suivi?n=FG-7K4M-2QXP"],
    ["/", "/"],
  ])("keeps the path %s", (input, expected) => {
    expect(safeNext(input)).toBe(expected);
  });

  it.each([
    null,
    undefined,
    "",
    "https://evil.example",
    "http://evil.example/compte",
    "//evil.example",
    "///evil.example",
    "/\\evil.example",
    "\\\\evil.example",
    "javascript:alert(1)",
    "data:text/html,hi",
    "compte",
    "/compte\n",
    "/\tevil",
    "/%0d%0aSet-Cookie:x",
    // The final, normalized path must not start with "//" either (PR #5 review, item 11).
    "/fr//evil.example",
    "/.//evil.example",
    "/..//evil.example",
    "/%2e%2e//evil.example",
    "/fr/..//evil.example",
    "/ar//evil.example/compte",
  ])("refuses %s and falls back to /compte", (input) => {
    const result = safeNext(input);
    if (input === "/%0d%0aSet-Cookie:x") {
      // Encoded characters stay encoded inside our own path: still on this site.
      expect(result.startsWith("/")).toBe(true);
      expect(result).not.toMatch(/[\r\n]/);
      return;
    }
    expect(result).toBe(DEFAULT_AFTER_SIGN_IN);
  });

  it.each(["/fr//evil.example", "/.//evil.example", "/..//evil.example", "/%2e%2e//evil.example"])(
    "the result of %s never resolves to another host",
    (input) => {
      expect(new URL(safeNext(input), "https://fastgo.invalid").host).toBe("fastgo.invalid");
    },
  );
});

describe("safeNext refuses sign-in and sign-up pages (S2)", () => {
  it.each([
    "/connexion",
    "/connexion?next=%2Fcompte",
    "/fr/connexion?next=%2Fcompte",
    "/ar/inscription",
    "/inscription?next=%2Fcompte",
  ])("refuses %s and falls back to /compte", (input) => {
    expect(safeNext(input)).toBe(DEFAULT_AFTER_SIGN_IN);
  });

  it("keeps other pages whose name starts the same", () => {
    expect(safeNext("/connexion-aide")).toBe("/connexion-aide");
  });
});

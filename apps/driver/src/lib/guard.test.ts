import { describe, expect, it } from "vitest";
import { locales } from "@fastgo/i18n";
import { nextAfterSignIn, signInRedirect } from "./guard";

describe("session guard: where an unsigned visit goes (GH-49 D0, LIV-01)", () => {
  it.each(locales.map((l) => [l]))("sends to /%s/connexion and keeps the target", (locale) => {
    expect(signInRedirect(locale, `/${locale}/profil`, "")).toBe(
      `/${locale}/connexion?next=${encodeURIComponent("/profil")}`,
    );
  });

  it("keeps the query string of the target and encodes it", () => {
    const url = signInRedirect("fr", "/fr/missions", "?a=1&b=2");
    const next = new URL(url, "https://x.invalid").searchParams.get("next");
    expect(next).toBe("/missions?a=1&b=2");
  });
});

describe("nextAfterSignIn: only a same-site path is followed", () => {
  it("returns the target with the current language", () => {
    expect(nextAfterSignIn("?next=%2Fprofil", "ar")).toBe("/ar/profil");
    expect(nextAfterSignIn(`?next=${encodeURIComponent("/fr/caisse")}`, "en")).toBe("/en/caisse");
  });

  it("keeps a query string", () => {
    expect(nextAfterSignIn(`?next=${encodeURIComponent("/missions?a=1")}`, "fr")).toBe(
      "/fr/missions?a=1",
    );
  });

  it.each([
    ["no next", ""],
    ["an empty next", "?next="],
    ["an absolute URL", `?next=${encodeURIComponent("https://evil.example/x")}`],
    ["a protocol-relative URL", `?next=${encodeURIComponent("//evil.example")}`],
    ["a backslash", `?next=${encodeURIComponent("/\\evil.example")}`],
    ["a javascript scheme", `?next=${encodeURIComponent("javascript:alert(1)")}`],
    ["the sign-in page itself", `?next=${encodeURIComponent("/connexion")}`],
    ["the sign-in page with a locale", `?next=${encodeURIComponent("/fr/connexion")}`],
    ["a double slash after the locale", `?next=${encodeURIComponent("/fr//evil.example")}`],
  ])("falls back to the missions screen for %s", (_name, search) => {
    expect(nextAfterSignIn(search, "fr")).toBe("/fr/missions");
  });
});

import { describe, expect, it, vi } from "vitest";
import { leaveForSignInOnce, signInUrl } from "./unauthorized";

describe("401 redirects to sign-in (#20)", () => {
  it("keeps a same-site path in ?next=", () => {
    expect(signInUrl("fr", "/compte/commandes?x=1")).toBe(
      "/fr/connexion?next=" + encodeURIComponent("/compte/commandes?x=1"),
    );
  });

  it.each([
    "https://evil.example/x",
    "//evil.example",
    "/\\evil.example",
    "javascript:alert(1)",
    "",
  ])("refuses %j: no next, or the safe default", (bad) => {
    const url = signInUrl("fr", bad);
    expect(url).not.toContain("evil");
    expect(url).not.toContain("javascript");
    expect(url.startsWith("/fr/connexion")).toBe(true);
  });

  // S2: a 401 inside a page that is already leaving to sign-in must not nest a sign-in URL.
  it.each([
    ["/connexion?next=%2Fcompte%2Fcommandes%2FFG-5A1C-0002", "/compte/commandes/FG-5A1C-0002"],
    ["/fr/connexion?next=%2Fcompte%2Fcommandes%3Fpage%3D2", "/compte/commandes?page=2"],
    ["/ar/inscription?next=%2Fcompte%2Fprofil", "/compte/profil"],
    ["/%63onnexion?next=%2Fcompte%2Fprofil", "/compte/profil"],
    ["/fr/CONNEXION?next=%2Fcompte%2Fprofil", "/compte/profil"],
  ])("a 401 on %s keeps the original page, not the sign-in URL", (current, original) => {
    expect(signInUrl("fr", current)).toBe("/fr/connexion?next=" + encodeURIComponent(original));
  });

  it.each([
    "/connexion",
    "/fr/connexion?next=%2Fconnexion",
    "/connexion?next=%2Fconnexion%3Fnext%3D%252Fconnexion",
    "/inscription?next=%2Finscription",
    "/connexion?next=https%3A%2F%2Fevil.example",
  ])("a 401 on %s gives a sign-in URL whose next is never a sign-in or sign-up URL", (current) => {
    const url = new URL(signInUrl("fr", current), "https://fastgo.invalid");
    expect(url.pathname).toBe("/fr/connexion");
    const next = url.searchParams.get("next");
    if (next !== null) expect(next).not.toMatch(/^\/(connexion|inscription)(\/|\?|$)/);
    expect(url.search.match(/next=/g)?.length ?? 0).toBeLessThanOrEqual(1);
  });
});

describe("leaveForSignInOnce: one redirect on a 401 write", () => {
  it("does not navigate when the session copy is gone (the account guard redirects)", () => {
    const assign = vi.fn();
    expect(leaveForSignInOnce("fr", "/compte/reclamations/T-1", assign, () => false)).toBe(false);
    expect(assign).not.toHaveBeenCalled();
  });

  it("navigates once when the copy is still there (nothing else will)", () => {
    const assign = vi.fn();
    expect(leaveForSignInOnce("fr", "/compte/reclamations/T-1", assign, () => true)).toBe(true);
    expect(assign).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith(
      "/fr/connexion?next=" + encodeURIComponent("/compte/reclamations/T-1"),
    );
  });
});

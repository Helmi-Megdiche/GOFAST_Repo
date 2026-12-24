import { BACKOFFICE_ROLES } from "@fastgo/domain";
import { describe, expect, it } from "vitest";
import { afterSignInPath, guardDecision, type MeLike } from "./guard";

// GH-25 25b: the decision of the shell, as a pure function. The API is the authority; this only decides what the browser shows.

const staff = (role: string | null, over: Partial<MeLike> = {}): MeLike => ({
  kind: "staff",
  role,
  name: "Test",
  ...over,
});

describe("the shell guard: one answer per case of the brief", () => {
  it("401 (no session): go to the sign-in page, keeping the way back", () => {
    expect(guardDecision(null, { kind: "slug", slug: "factures" })).toEqual({ action: "signIn" });
    expect(guardDecision(null, { kind: "landing" })).toEqual({ action: "signIn" });
  });

  it("a customer or a merchant: sign the session out, then the sign-in page with the neutral message", () => {
    expect(
      guardDecision({ kind: "customer", role: "individual", name: "C" }, { kind: "landing" }),
    ).toEqual({ action: "refuse" });
    expect(
      guardDecision(
        { kind: "merchant", role: "merchant", name: "M" },
        { kind: "slug", slug: "commandes" },
      ),
    ).toEqual({ action: "refuse" });
  });

  it("a driver (a staff account of the driver app): refused like a customer", () => {
    expect(guardDecision(staff("driver"), { kind: "landing" })).toEqual({ action: "refuse" });
  });

  it("a staff account with no back-office role (null, anything unknown): the no-role page", () => {
    for (const role of [null, "root", "", "Admin"])
      expect(guardDecision(staff(role), { kind: "landing" }), String(role)).toEqual({
        action: "noRole",
      });
  });

  it("a route the role may not see: no access, in place (no redirect)", () => {
    expect(guardDecision(staff("cashier"), { kind: "slug", slug: "dispatch" })).toEqual({
      action: "noAccess",
    });
    expect(guardDecision(staff("admin"), { kind: "slug", slug: "caisses" })).toEqual({
      action: "noAccess",
    });
    expect(guardDecision(staff("agent"), { kind: "slug", slug: "reglements" })).toEqual({
      action: "noAccess",
    });
  });

  it("a route the role may see is allowed", () => {
    expect(guardDecision(staff("accountant"), { kind: "slug", slug: "reglements" })).toEqual({
      action: "allow",
    });
    expect(guardDecision(staff("cashier"), { kind: "slug", slug: "caisses" })).toEqual({
      action: "allow",
    });
  });

  it("a slug that is not a screen: not found", () => {
    expect(guardDecision(staff("admin"), { kind: "slug", slug: "nope" })).toEqual({
      action: "notFound",
    });
  });

  it("the landing target goes to the landing page of the role (Cpt Factures, Cai Caisses, the others the dashboard)", () => {
    expect(guardDecision(staff("accountant"), { kind: "landing" })).toEqual({
      action: "landing",
      slug: "factures",
    });
    expect(guardDecision(staff("cashier"), { kind: "landing" })).toEqual({
      action: "landing",
      slug: "caisses",
    });
    for (const role of [
      "management",
      "operations",
      "agent",
      "logistics",
      "customer_service",
      "admin",
    ])
      expect(guardDecision(staff(role), { kind: "landing" }), role).toEqual({
        action: "landing",
        slug: "tableau-de-bord",
      });
  });
});

describe("afterSignInPath: ?next= is honoured only for a same-site path the role may see", () => {
  it("honours a screen of the role", () => {
    expect(afterSignInPath("accountant", "/reglements")).toBe("/reglements");
    expect(afterSignInPath("admin", "/utilisateurs")).toBe("/utilisateurs");
    expect(afterSignInPath("admin", "/utilisateurs/")).toBe("/utilisateurs");
  });
  it("goes to the landing page when the role may not see it, or when there is nothing to honour", () => {
    expect(afterSignInPath("cashier", "/dispatch")).toBe("/caisses");
    expect(afterSignInPath("admin", "/caisses")).toBe("/tableau-de-bord");
    expect(afterSignInPath("accountant", null)).toBe("/factures");
    expect(afterSignInPath("agent", undefined)).toBe("/tableau-de-bord");
    expect(afterSignInPath("agent", "")).toBe("/tableau-de-bord");
  });
  it("refuses anything that is not a same-site path to a screen: another site, a protocol-relative URL, a backslash, a script, no leading slash, no such screen", () => {
    // the agent sees /commandes, so a refusal shows as the landing page, never as the path that was asked for
    for (const bad of [
      "https://evil.example/commandes",
      "//evil.example/commandes",
      "/\\evil.example/commandes",
      "javascript:alert(1)",
      "commandes",
      "/nope",
      "/compte",
    ])
      expect(afterSignInPath("agent", bad), bad).toBe("/tableau-de-bord");
  });
  it("drops a language prefix (the router adds it back)", () => {
    expect(afterSignInPath("agent", "/ar/commandes")).toBe("/commandes");
  });
  it("keeps the query and drops the fragment on a screen of the role (#231)", () => {
    expect(afterSignInPath("accountant", "/reglements?x=1#top")).toBe("/reglements?x=1");
    expect(afterSignInPath("accountant", "/reglements#top")).toBe("/reglements");
    expect(afterSignInPath("agent", "/commandes/?status=received")).toBe(
      "/commandes?status=received",
    );
  });
});

describe("afterSignInPath: back to the same page with the same filters (#231)", () => {
  const LANDING = "/tableau-de-bord";
  const ID = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a01";

  it("honours a detail id and a nested path below a screen the role may open", () => {
    expect(afterSignInPath("agent", `/commandes/${ID}`)).toBe(`/commandes/${ID}`);
    expect(afterSignInPath("agent", `/commandes/${ID}/modifier/`)).toBe(
      `/commandes/${ID}/modifier`,
    );
    expect(afterSignInPath("agent", `/ar/commandes/${ID}?a=1`)).toBe(`/commandes/${ID}?a=1`);
  });

  it("keeps every filter of the query, repeated ones included", () => {
    expect(afterSignInPath("agent", "/commandes?status=received&status=delivered&late=1")).toBe(
      "/commandes?status=received&status=delivered&late=1",
    );
  });

  it("keeps accents and encoded characters of the query, encoded once", () => {
    expect(afterSignInPath("agent", "/commandes?q=Béja")).toBe("/commandes?q=B%C3%A9ja");
    expect(afterSignInPath("agent", "/commandes?q=B%C3%A9ja&r=a%26b%3Dc%23d%2Fe")).toBe(
      "/commandes?q=B%C3%A9ja&r=a%26b%3Dc%23d%2Fe",
    );
  });

  it("refuses hosts, encoded slashes and backslashes, even below a screen of the role", () => {
    for (const bad of [
      "//commandes/x",
      "https://evil.example/commandes/x",
      "/\\evil.example/commandes",
      "/commandes%2f..%2futilisateurs",
      "/commandes/%5c%5cevil.example",
      "/commandes/%E0%A4%A",
      "/..//evil.example/commandes",
      "/fr//evil.example",
    ])
      expect(afterSignInPath("agent", bad), bad).toBe(LANDING);
  });

  it("judges the path after its dot segments: climbing to a screen the role may not open goes to the landing page", () => {
    for (const bad of [
      "/commandes/../utilisateurs",
      "/commandes/%2e%2e/utilisateurs",
      `/commandes/${ID}/../../utilisateurs?x=1`,
    ])
      expect(afterSignInPath("agent", bad), bad).toBe(LANDING);
    expect(afterSignInPath("admin", "/commandes/../utilisateurs")).toBe("/utilisateurs");
  });

  it("sends another role to its own landing page", () => {
    expect(afterSignInPath("cashier", `/commandes/${ID}?a=1`)).toBe("/caisses");
    expect(afterSignInPath("accountant", "/commandes?status=received")).toBe("/factures");
  });

  it("never returns a protocol-relative address", () => {
    for (const next of ["/commandes//evil.example", "/commandes/.//x", "/commandes/..//commandes"])
      expect(afterSignInPath("agent", next).startsWith("//"), next).toBe(false);
  });
});

describe("GES-02 A28 XA5 DR31: hr", () => {
  it("DR36 lands on HR, opens it and the documents, and nothing else", () => {
    expect(guardDecision(staff("hr"), { kind: "landing" })).toEqual({
      action: "landing",
      slug: "rh",
    });
    expect(guardDecision(staff("hr"), { kind: "slug", slug: "rh" })).toEqual({ action: "allow" });
    expect(guardDecision(staff("hr"), { kind: "slug", slug: "documents" })).toEqual({
      action: "allow",
    });
    for (const slug of ["commandes", "tableau-de-bord", "alertes", "livreurs", "parametres"])
      expect(guardDecision(staff("hr"), { kind: "slug", slug }), slug).toEqual({
        action: "noAccess",
      });
    expect(guardDecision(staff("hr"), { kind: "slug", slug: "nope" })).toEqual({
      action: "notFound",
    });
  });
  it("?next= is honoured on HR and the documents only", () => {
    expect(afterSignInPath("hr", "/rh?onglet=conges")).toBe("/rh?onglet=conges");
    expect(afterSignInPath("hr", "/documents?q=x")).toBe("/documents?q=x");
    expect(afterSignInPath("hr", "/commandes")).toBe("/rh");
    expect(afterSignInPath("hr", null)).toBe("/rh");
  });
});

describe("RA7 the alerts page", () => {
  it("is open to every back-office role, and can be returned to after sign-in", () => {
    for (const role of BACKOFFICE_ROLES) {
      expect(guardDecision(staff(role), { kind: "slug", slug: "alertes" })).toEqual({
        action: "allow",
      });
      expect(afterSignInPath(role, "/alertes?etat=toutes")).toBe("/alertes?etat=toutes");
    }
  });
});

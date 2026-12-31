import { describe, expect, it } from "vitest";
import { SPACE_NAV, SPACE_ROWS, SPACE_TABS, isCurrent, visibleNav } from "./space-nav-items";

describe("space nav", () => {
  it.each(["customer", "merchant"] as const)(
    "L3: every page of the menu is in the phone's bar or in its rows, once (%s)",
    (kind) => {
      const tabs = SPACE_TABS[kind].map((tab) => tab.href);
      const others = SPACE_NAV[kind].filter((entry) => !tabs.includes(entry.href));
      expect(SPACE_ROWS[kind].flat().sort()).toEqual(others.map((entry) => entry.key).sort());
    },
  );

  it("shows only the entries whose page exists (home, orders, invoices, claims, addresses, profile for a customer): no dead link", () => {
    expect(visibleNav("customer", null).map((e) => e.href)).toEqual([
      "/compte",
      "/compte/commandes",
      "/compte/factures",
      "/compte/reclamations",
      "/compte/adresses",
      "/compte/profil",
    ]);
    // PRO-01 to PRO-06: a user reads the points and prints labels (EX12); the money, the team and the company are the admins' (H5).
    for (const role of ["admin", "user"] as const) {
      expect(visibleNav("merchant", role).map((e) => e.href)).toEqual([
        "/pro",
        "/pro/commandes",
        "/pro/retours",
        "/pro/import",
        "/pro/etiquettes",
        ...(role === "admin" ? ["/pro/cod", "/pro/factures", "/pro/releves"] : []),
        "/pro/points",
        ...(role === "admin" ? ["/pro/equipe"] : []),
        "/pro/api",
        "/pro/reclamations",
        ...(role === "admin" ? ["/pro/entreprise"] : []),
        "/pro/email",
      ]);
    }
  });

  it("PRO-07: the API entry stays current on its documentation", () => {
    expect(isCurrent("merchant", "/pro/api", "/pro/api/documentation")).toBe(true);
  });

  it("lists every route of the umbrella, admin-only ones for the merchant admin", () => {
    expect(SPACE_NAV.customer.map((e) => e.href)).toEqual([
      "/compte",
      "/compte/commandes",
      "/compte/factures",
      "/compte/reclamations",
      "/compte/adresses",
      "/compte/profil",
    ]);
    expect(SPACE_NAV.merchant.map((e) => e.href)).toEqual([
      "/pro",
      "/pro/commandes",
      "/pro/retours",
      "/pro/import",
      "/pro/etiquettes",
      "/pro/cod",
      "/pro/factures",
      "/pro/releves",
      "/pro/points",
      "/pro/equipe",
      "/pro/api",
      "/pro/reclamations",
      "/pro/entreprise",
      "/pro/email",
    ]);
    const adminOnly = SPACE_NAV.merchant.filter((e) => e.roles).map((e) => e.href);
    expect(adminOnly).toEqual([
      "/pro/cod",
      "/pro/factures",
      "/pro/releves",
      "/pro/equipe",
      "/pro/entreprise",
    ]);
  });

  it("H5 EX09 EX11 EX12: invoices, COD, statements, the team and the company page are for a company admin; a user has no entry", () => {
    for (const key of ["cod", "statements", "team", "company"] as const) {
      expect(visibleNav("merchant", "user").map((e) => e.key)).not.toContain(key);
      expect(visibleNav("merchant", "admin").map((e) => e.key)).toContain(key);
    }
    expect(visibleNav("merchant", "user").map((e) => e.key)).not.toContain("invoices");
    expect(visibleNav("merchant", "admin").map((e) => e.key)).toContain("invoices");
    expect(visibleNav("merchant", "admin", () => false).map((e) => e.key)).not.toContain(
      "invoices",
    );
  });
});

describe("space nav under the account flag (20-d, RV-28)", () => {
  const none = () => false;
  const all = () => true;

  it("hides invoices, claims and addresses when the api has no route for them; home, orders and profile stay", () => {
    expect(visibleNav("customer", null, none).map((e) => e.href)).toEqual([
      "/compte",
      "/compte/commandes",
      "/compte/profil",
    ]);
  });

  it("shows them all again when every capability is on", () => {
    expect(visibleNav("customer", null, all)).toEqual(visibleNav("customer", null));
  });

  it("asks about the right feature per entry", () => {
    const asked: string[] = [];
    visibleNav("customer", null, (f) => {
      asked.push(f);
      return true;
    });
    expect(asked).toEqual(["invoices", "claims", "addressBook"]);
  });
});

describe("current entry (RC1)", () => {
  it("marks a merchant's Commandes on the list and on a detail; other entries on their own page only", () => {
    expect(isCurrent("merchant", "/pro/commandes", "/pro/commandes")).toBe(true);
    expect(isCurrent("merchant", "/pro/commandes", "/pro/commandes/FG-5A1C-0002")).toBe(true);
    expect(isCurrent("merchant", "/pro/factures", "/pro/factures/FAC-2026-0000001")).toBe(true);
    expect(isCurrent("merchant", "/pro", "/pro/commandes")).toBe(false);
    expect(isCurrent("merchant", "/pro/cod", "/pro/cod/1")).toBe(false);
    expect(isCurrent("customer", "/compte/commandes", "/compte/commandes/X")).toBe(false);
  });
});

describe("ESP-06 merchant claims in the nav", () => {
  it("follows the claims feature and stays current on every claim page", () => {
    expect(visibleNav("merchant", "user", () => false).map((e) => e.key)).not.toContain("claims");
    expect(isCurrent("merchant", "/pro/reclamations", "/pro/reclamations/nouvelle")).toBe(true);
    expect(isCurrent("merchant", "/pro/reclamations", "/pro/reclamations/T-2041")).toBe(true);
  });
});

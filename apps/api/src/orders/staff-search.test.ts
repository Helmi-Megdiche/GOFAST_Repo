import { describe, expect, it } from "vitest";
import {
  eventActorOf,
  isStaffRole,
  parseSearch,
  staffOnlyFields,
  STAFF_ONLY_PARAMS,
} from "./staff-search.ts";

// GH-221 P2a, BO-03: the staff search box (`q`) and the staff-only filters of listOrders, as pure rules.

describe("BO-03 GH-221: parseSearch (the `q` of the staff list)", () => {
  it("an E.164 phone is an exact phone search only (sender or recipient), never a name search", () => {
    expect(parseSearch("+21620000001")).toEqual({
      phone: "+21620000001",
      trackingPrefix: null,
      namePattern: null,
    });
  });
  it("a full tracking number or a prefix of one is a tracking search (upper-cased)", () => {
    expect(parseSearch("fg-7k4m-2qxp").trackingPrefix).toBe("FG-7K4M-2QXP");
    expect(parseSearch("FG-7K").trackingPrefix).toBe("FG-7K");
    expect(parseSearch("FG-7K4M-").trackingPrefix).toBe("FG-7K4M-");
    expect(parseSearch("F").trackingPrefix).toBe("F");
  });
  it("a text that is not a tracking prefix is not one (FG-7K4M-2QXPX is one character too long)", () => {
    expect(parseSearch("FG-7K4M-2QXPX").trackingPrefix).toBeNull();
    expect(parseSearch("FX-7K").trackingPrefix).toBeNull();
  });
  it("a name needs 3 characters: 1 or 2 give no search at all (an empty page, not a 400)", () => {
    expect(parseSearch("sa")).toEqual({ phone: null, trackingPrefix: null, namePattern: null });
    expect(parseSearch("  a ")).toEqual({ phone: null, trackingPrefix: null, namePattern: null });
    expect(parseSearch("sam").namePattern).toBe("%sam%");
  });
  it("the characters of a LIKE pattern are escaped, so a `%` or `_` is only itself", () => {
    expect(parseSearch("a%b_c\\d").namePattern).toBe("%a\\%b\\_c\\\\d%");
  });
  it("a name that is also a tracking prefix searches both (the contract says a tracking number or its prefix, and names)", () => {
    const s = parseSearch("FG-");
    expect(s.trackingPrefix).toBe("FG-");
    expect(s.namePattern).toBe("%FG-%");
  });
  it.each([
    ["20 811 111"],
    ["20811111"],
    ["0021620811111"],
    ["+216 20 811 111"],
    ["216 20 811 111".replace("216 ", "+216")],
    ["٢٠ ٨١١ ١١١"],
    ["+٢١٦٢٠٨١١١١١"],
    ["20-811-111"],
  ])("BO-03 GH-221: the phone form %s is the exact phone +21620811111", (text) => {
    expect(parseSearch(text)).toEqual({
      phone: "+21620811111",
      trackingPrefix: null,
      namePattern: null,
    });
  });
  it("a number that is no Tunisian phone (7 or 9 digits) stays a name search", () => {
    expect(parseSearch("2081111").phone).toBeNull();
    expect(parseSearch("208111111").phone).toBeNull();
  });
  it("the text is trimmed", () => {
    expect(parseSearch("  Sami Test ").namePattern).toBe("%Sami Test%");
  });
});

describe("BO-03 DR04 GH-221: staffOnlyFields (what a customer may not send)", () => {
  it("names every staff-only parameter that is present, in contract order, `false` included", () => {
    expect(
      staffOnlyFields({
        q: "abc",
        service: ["express"],
        zone: "z",
        driver_id: "d",
        customer_record_id: "c",
        unassigned: false,
        late: true,
      }),
    ).toEqual(["q", "service", "zone", "driver_id", "customer_record_id", "unassigned", "late"]);
  });
  it("names nothing for the filters every account has", () => {
    expect(
      staffOnlyFields({ status: ["received"], from: "2026-01-01", tracking: "FG-AAAA-0001" }),
    ).toEqual([]);
  });
  it("the list of staff-only parameters is the contract's seven", () => {
    expect([...STAFF_ONLY_PARAMS]).toEqual([
      "q",
      "service",
      "zone",
      "driver_id",
      "customer_record_id",
      "unassigned",
      "late",
    ]);
  });
});

describe("BO-03 GH-221: isStaffRole", () => {
  it("an individual and a merchant are not staff; the roles that read orders are", () => {
    expect(isStaffRole("individual")).toBe(false);
    expect(isStaffRole("merchant")).toBe(false);
    for (const r of ["agent", "operations", "logistics", "customer_service", "admin"])
      expect(isStaffRole(r)).toBe(true);
  });
  it("it is an allow-list (the roles of core.staff_reads_orders): driver, accountant, management, cashier and unknown roles are not staff", () => {
    for (const r of ["driver", "cashier", "accountant", "management", "", "root", "Admin"])
      expect(isStaffRole(r)).toBe(false);
  });
});

describe("BO-03 R105 GH-221: eventActorOf (who made a change, as staff see it)", () => {
  it("no account is the system, with no name", () => {
    expect(eventActorOf({ hasActor: false, role: null, name: null, status: null })).toEqual({
      kind: "system",
      name: null,
    });
  });
  it("customers, merchants, drivers and staff keep their kind and their name", () => {
    expect(
      eventActorOf({ hasActor: true, role: "individual", name: "Sami Test", status: "active" }),
    ).toEqual({ kind: "customer", name: "Sami Test" });
    expect(
      eventActorOf({ hasActor: true, role: "merchant", name: "Boutique Test", status: "active" }),
    ).toEqual({ kind: "customer", name: "Boutique Test" });
    expect(
      eventActorOf({ hasActor: true, role: "driver", name: "Driver Test", status: "active" }),
    ).toEqual({ kind: "driver", name: "Driver Test" });
    expect(
      eventActorOf({ hasActor: true, role: "agent", name: "Mehdi Test", status: "active" }),
    ).toEqual({ kind: "staff", name: "Mehdi Test" });
  });
  it("a closed account keeps its kind and loses its name, even if a name were still stored (R105)", () => {
    expect(
      eventActorOf({ hasActor: true, role: "individual", name: "Sami Test", status: "closed" }),
    ).toEqual({ kind: "customer", name: null });
    expect(
      eventActorOf({ hasActor: true, role: "agent", name: "Mehdi Test", status: "closed" }),
    ).toEqual({ kind: "staff", name: null });
  });
  it("ZB3 BO-11: a driver whose access is closed keeps their name on the work they did", () => {
    expect(
      eventActorOf({ hasActor: true, role: "driver", name: "Driver Test", status: "closed" }),
    ).toEqual({ kind: "driver", name: "Driver Test" });
  });
});

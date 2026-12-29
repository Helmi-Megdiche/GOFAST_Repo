import { describe, expect, it } from "vitest";
import { searchScope, searchTarget } from "./top-search";

describe("BO2 the search of the top bar", () => {
  it("offers only the lists of the role, and no field to a role that has neither", () => {
    expect(searchScope("admin")).toBe("all");
    expect(searchScope("cashier")).toBeNull();
    expect(searchScope("hr")).toBeNull();
  });

  it("a tracking number opens the orders, however it is typed; a name or a phone opens the customers", () => {
    expect(searchTarget(" fg-7k4m-2qxp ", "all")).toBe("/commandes?tracking=FG-7K4M-2QXP");
    expect(searchTarget("Amel B.", "all")).toBe("/clients?q=Amel+B.");
    expect(searchTarget("+216 20 000 000", "all")).toBe("/clients?q=%2B216+20+000+000");
  });

  it("a tracking number with a mistake opens the orders, which show the right form", () => {
    expect(searchTarget("fg-7k4m-2q", "all")).toBe("/commandes?tracking=fg-7k4m-2q");
  });

  it("a role with one list searches there; an empty field goes nowhere", () => {
    expect(searchTarget("Amel", "orders")).toBe("/commandes?tracking=Amel");
    expect(searchTarget("FG-7K4M-2QXP", "customers")).toBe("/clients?q=FG-7K4M-2QXP");
    expect(searchTarget("   ", "all")).toBeNull();
    expect(searchTarget("Amel", null)).toBeNull();
  });
});

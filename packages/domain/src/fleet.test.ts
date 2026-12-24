import { describe, expect, it } from "vitest";
import {
  EQUIPMENT_CONDITIONS,
  EXPENSE_CATEGORIES,
  EXPENSE_MAX_MILLIMES,
  EXPENSE_READERS,
  EXPENSE_WRITERS,
  FLEET_READERS,
  FLEET_WRITERS,
  MAINTENANCE_SOON_DAYS,
  MAINTENANCE_SOON_KM,
  MILEAGE_MAX_KM,
  equipmentCanBeHeld,
  expenseNeedsVehicle,
  maintenanceState,
} from "./fleet";

const TODAY = "2026-12-15";
const state = (
  dueOn: string | null,
  dueKm: number | null,
  mileageKm: number | null = 10_000,
  doneOn: string | null = null,
) => maintenanceState({ dueOn, dueKm, doneOn }, TODAY, mileageKm);

describe("GES-07: the state of a maintenance", () => {
  it("GES-07: warns 30 days or 500 km ahead", () => {
    expect([MAINTENANCE_SOON_DAYS, MAINTENANCE_SOON_KM]).toEqual([30, 500]);
  });

  it.each([
    ["GES-07: the day before today is overdue", "2026-12-14", "overdue"],
    ["GES-07: today is soon, not overdue", "2026-12-15", "soon"],
    ["GES-07: 30 days ahead, across the year, is soon", "2027-01-14", "soon"],
    ["GES-07: 31 days ahead is planned", "2027-01-15", "planned"],
  ])("%s", (_, dueOn, expected) => {
    expect(state(dueOn, null)).toBe(expected);
  });

  it.each([
    ["GES-07: the km reached is overdue", 10_000, "overdue"],
    ["GES-07: the km passed is overdue", 9_999, "overdue"],
    ["GES-07: 1 km left is soon", 10_001, "soon"],
    ["GES-07: 500 km left is soon", 10_500, "soon"],
    ["GES-07: 501 km left is planned", 10_501, "planned"],
  ])("%s", (_, dueKm, expected) => {
    expect(state(null, dueKm)).toBe(expected);
  });

  it("GES-07: date and km, whichever comes first", () => {
    expect(state("2027-06-01", 10_000)).toBe("overdue");
    expect(state("2026-12-01", 90_000)).toBe("overdue");
    expect(state("2027-06-01", 10_200)).toBe("soon");
    expect(state("2026-12-20", 90_000)).toBe("soon");
    expect(state("2027-06-01", 90_000)).toBe("planned");
  });

  it("GES-07: with no known mileage only the date counts", () => {
    expect(state(null, 100, null)).toBe("planned");
    expect(state("2026-12-14", 100, null)).toBe("overdue");
  });

  it("GES-07: done once it has a done day, whatever was due", () => {
    expect(state("2026-01-01", 1, 10_000, "2026-12-01")).toBe("done");
  });
});

describe("GES-07: expenses and equipment", () => {
  it("GES-07: fuel, maintenance, insurance and inspection need a vehicle", () => {
    expect([...EXPENSE_CATEGORIES]).toEqual([
      "fuel",
      "maintenance",
      "insurance",
      "inspection",
      "equipment",
      "other",
    ]);
    expect(EXPENSE_CATEGORIES.filter(expenseNeedsVehicle)).toEqual([
      "fuel",
      "maintenance",
      "insurance",
      "inspection",
    ]);
  });

  it("GES-07: lost and retired equipment has no holder", () => {
    expect([...EQUIPMENT_CONDITIONS]).toEqual(["good", "toRepair", "lost", "retired"]);
    expect(EQUIPMENT_CONDITIONS.filter(equipmentCanBeHeld)).toEqual(["good", "toRepair"]);
  });

  it("GES-07: the limits of a km reading and of an amount in millimes", () => {
    expect([MILEAGE_MAX_KM, EXPENSE_MAX_MILLIMES]).toEqual([2_000_000, 100_000_000_000]);
  });

  it("GES-07 DR19: who reads and writes; the accountant reads expenses only", () => {
    expect([...FLEET_READERS]).toEqual(["management", "operations", "logistics", "admin"]);
    expect([...FLEET_WRITERS]).toEqual(["logistics", "admin"]);
    expect([...EXPENSE_READERS]).toEqual([
      "management",
      "operations",
      "logistics",
      "accountant",
      "admin",
    ]);
    expect([...EXPENSE_WRITERS]).toEqual(["logistics", "admin"]);
  });
});

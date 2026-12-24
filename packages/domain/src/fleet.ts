// GES-07: the mileage, maintenance, equipment and expenses of the fleet. All PROVISIONAL: the cahier has one line. Days are
// `YYYY-MM-DD` in Africa/Tunis; the caller gives today.
import type { BackofficeRole } from "./rights";

/** A planned maintenance is `soon` this many days, or this many km, before it is due. */
export const MAINTENANCE_SOON_DAYS = 30;
export const MAINTENANCE_SOON_KM = 500;

/** The largest km reading accepted. */
export const MILEAGE_MAX_KM = 2_000_000;
/** The largest amount of one expense, in millimes. */
export const EXPENSE_MAX_MILLIMES = 100_000_000_000;

export const EXPENSE_CATEGORIES = [
  "fuel",
  "maintenance",
  "insurance",
  "inspection",
  "equipment",
  "other",
] as const;
export type FleetExpenseCategory = (typeof EXPENSE_CATEGORIES)[number];

export const expenseNeedsVehicle = (category: FleetExpenseCategory): boolean =>
  category !== "equipment" && category !== "other";

export const EQUIPMENT_CONDITIONS = ["good", "toRepair", "lost", "retired"] as const;
export type EquipmentCondition = (typeof EQUIPMENT_CONDITIONS)[number];

/** A lost or retired item has no holder. */
export const equipmentCanBeHeld = (condition: EquipmentCondition): boolean =>
  condition === "good" || condition === "toRepair";

/** DR19: the mileage, the maintenance and the equipment. */
export const FLEET_READERS = [
  "management",
  "operations",
  "logistics",
  "admin",
] as const satisfies readonly BackofficeRole[];
export const FLEET_WRITERS = ["logistics", "admin"] as const satisfies readonly BackofficeRole[];

/** The expenses and their receipts. The accountant also adds a receipt (`DOCUMENTS.expense_receipt`). */
export const EXPENSE_READERS = [
  "management",
  "operations",
  "logistics",
  "accountant",
  "admin",
] as const satisfies readonly BackofficeRole[];
export const EXPENSE_WRITERS = FLEET_WRITERS;

export type MaintenanceState = "planned" | "soon" | "overdue" | "done";

const daysFrom = (from: string, to: string): number =>
  Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);

/** By date and by km, whichever comes first. `mileageKm` null: the km of the vehicle are unknown, only the date counts. */
export function maintenanceState(
  work: { dueOn: string | null; dueKm: number | null; doneOn: string | null },
  today: string,
  mileageKm: number | null,
): MaintenanceState {
  if (work.doneOn !== null) return "done";
  const days = work.dueOn === null ? Infinity : daysFrom(today, work.dueOn);
  const km = work.dueKm === null || mileageKm === null ? Infinity : work.dueKm - mileageKm;
  if (days < 0 || km <= 0) return "overdue";
  return days <= MAINTENANCE_SOON_DAYS || km <= MAINTENANCE_SOON_KM ? "soon" : "planned";
}

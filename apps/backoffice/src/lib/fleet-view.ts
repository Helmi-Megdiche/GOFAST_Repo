import {
  DOCUMENTS,
  EQUIPMENT_CONDITIONS,
  EXPENSE_CATEGORIES,
  EXPENSE_READERS,
  FLEET_READERS,
  FLEET_WRITERS,
  type BackofficeRole,
  type EquipmentCondition,
  type FleetExpenseCategory,
} from "@fastgo/domain";
import { dayNumber } from "./dates";

// GES-07 (A27, DR19, DR31): who sees which tab, and what the address holds. The API checks every call again.

const has = (roles: readonly string[], role: BackofficeRole) => roles.includes(role);
export const readsFleet = (role: BackofficeRole): boolean => has(FLEET_READERS, role);
export const writesFleet = (role: BackofficeRole): boolean => has(FLEET_WRITERS, role);
export const readsExpenses = (role: BackofficeRole): boolean => has(EXPENSE_READERS, role);
/** The accountant also adds a receipt, but writes no expense. */
export const addsReceipts = (role: BackofficeRole): boolean =>
  has(DOCUMENTS.expense_receipt.adders, role);

export const FLEET_TABS = ["vehicules", "entretiens", "materiel", "depenses"] as const;
export type FleetTab = (typeof FLEET_TABS)[number];

export const fleetTabs = (role: BackofficeRole): FleetTab[] =>
  readsFleet(role) ? [...FLEET_TABS] : readsExpenses(role) ? ["depenses"] : [];

export const parseTab = (params: URLSearchParams, role: BackofficeRole): FleetTab => {
  const tabs = fleetTabs(role);
  return tabs.find((tab) => tab === params.get("vue")) ?? tabs[0] ?? "vehicules";
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const id = (value: string | null): string => (value && UUID.test(value) ? value : "");
const day = (value: string | null): string => (value && dayNumber(value) !== null ? value : "");
const one = <T extends string>(all: readonly T[], value: string | null): T | "" =>
  all.find((v) => v === value) ?? "";

/** The address of a tab: only what is set. */
function address(tab: FleetTab, entries: [string, string][]): string {
  const search = new URLSearchParams(tab === "vehicules" ? [] : [["vue", tab]]);
  for (const [name, value] of entries) if (value) search.set(name, value);
  return search.toString();
}

export type ExpenseFilters = {
  from: string;
  to: string;
  vehicle: string;
  category: FleetExpenseCategory | "";
  missing: boolean;
};

export const NO_EXPENSE_FILTERS: ExpenseFilters = {
  from: "",
  to: "",
  vehicle: "",
  category: "",
  missing: false,
};

export const parseExpenseFilters = (
  params: URLSearchParams,
  role: BackofficeRole,
): ExpenseFilters => ({
  from: day(params.get("du")),
  to: day(params.get("au")),
  // A vehicle is chosen from the fleet, which the accountant does not read.
  vehicle: readsFleet(role) ? id(params.get("vehicule")) : "",
  category: one(EXPENSE_CATEGORIES, params.get("categorie")),
  missing: params.get("justificatif") === "manquant",
});

export const expenseSearch = (f: ExpenseFilters): string =>
  address("depenses", [
    ["du", f.from],
    ["au", f.to],
    ["vehicule", f.vehicle],
    ["categorie", f.category],
    ["justificatif", f.missing ? "manquant" : ""],
  ]);

export const expenseQuery = (f: ExpenseFilters) => ({
  ...(f.from ? { from: f.from } : {}),
  ...(f.to ? { to: f.to } : {}),
  ...(f.vehicle ? { vehicle_id: f.vehicle } : {}),
  ...(f.category ? { category: f.category } : {}),
  ...(f.missing ? { receipt: "missing" as const } : {}),
});

export type EquipmentFilters = {
  condition: EquipmentCondition | "";
  vehicle: string;
  driver: string;
  q: string;
};

export const EQUIPMENT_SEARCH_MAX = 80;

export const parseEquipmentFilters = (params: URLSearchParams): EquipmentFilters => ({
  condition: one(EQUIPMENT_CONDITIONS, params.get("etat")),
  vehicle: id(params.get("vehicule")),
  driver: id(params.get("livreur")),
  q: (params.get("q") ?? "").trim().slice(0, EQUIPMENT_SEARCH_MAX),
});

export const equipmentSearch = (f: EquipmentFilters): string =>
  address("materiel", [
    ["etat", f.condition],
    ["vehicule", f.vehicle],
    ["livreur", f.driver],
    ["q", f.q],
  ]);

export type MaintenanceFilters = { done: boolean; vehicle: string };

export const parseMaintenanceFilters = (params: URLSearchParams): MaintenanceFilters => ({
  done: params.get("etat") === "faits",
  vehicle: id(params.get("vehicule")),
});

export const maintenanceSearch = (f: MaintenanceFilters): string =>
  address("entretiens", [
    ["etat", f.done ? "faits" : ""],
    ["vehicule", f.vehicle],
  ]);

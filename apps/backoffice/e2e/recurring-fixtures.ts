import type { components } from "@fastgo/contract";
import { DAY, MARSA, R_MARSA, stop } from "./rounds-fixtures";

// Fake recurring rounds for the e2e of A07 (GES-09). Typed on the contract. Fake names only.

type S = components["schemas"];

export const RR_YASMINE = "9b1d7c1e-0a52-4c0e-9b6a-1c1a1f5b6001";
export const RR_LAC = "9b1d7c1e-0a52-4c0e-9b6a-1c1a1f5b6002";
const company = (n: number) => `7c1d7c1e-0a52-4c0e-9b6a-1c1a1f5b70${String(n).padStart(2, "0")}`;

export const YASMINE_SHOP = { company_id: company(1), name: "Boutique Yasmine" };
export const AMAL = { company_id: company(2), name: "Atelier Amal" };
export const SAFA = { company_id: company(3), name: "Librairie Safa" };
/** Suspended: no longer offered by the list of merchants. */
export const ZINA = { company_id: company(4), name: "Parfums Zina" };
export const MERCHANTS: S["RecurringRoundMerchantList"] = { items: [AMAL, YASMINE_SHOP, SAFA] };

export const YASMINE: S["RecurringRound"] = {
  id: RR_YASMINE,
  name: "Tournée Boutique Yasmine",
  weekdays: [1, 2, 3, 4, 5, 6, 7],
  start_time: "11:00",
  merchants: [YASMINE_SHOP],
  average_parcels: 12,
  revision: 1,
};
export const LAC_MATIN: S["RecurringRound"] = {
  id: RR_LAC,
  name: "Lac matin",
  weekdays: [1, 3, 5],
  start_time: "09:00",
  merchants: [AMAL, ZINA],
  average_parcels: null,
  revision: 3,
};
export const RECURRING: S["RecurringRoundList"] = { items: [LAC_MATIN, YASMINE] };

const pickup = (n: number) => stop(n, { leg: "pickup", contact_name: `Boutique ${n}` });

/** No round yet: to prepare. */
export const DUE_NEW: S["DueRecurringRound"] = {
  recurring_round_id: RR_YASMINE,
  name: YASMINE.name,
  start_at: `${DAY}T10:00:00Z`,
  weekdays: YASMINE.weekdays,
  average_parcels: 12,
  round_id: null,
  waiting_count: 2,
  stops: [pickup(11), pickup(12)],
};
/** Its round is made (La Marsa), one order came after. */
export const DUE_LATE: S["DueRecurringRound"] = {
  recurring_round_id: RR_LAC,
  name: LAC_MATIN.name,
  start_at: `${DAY}T15:00:00Z`,
  weekdays: LAC_MATIN.weekdays,
  average_parcels: null,
  round_id: R_MARSA,
  waiting_count: 1,
  stops: [pickup(13)],
};
export const MARSA_RECURRING: S["Round"] = { ...MARSA, recurring_round_id: RR_LAC };

export const load = (
  name: string,
  stops: number,
  daily_capacity: number | null,
  state: S["ZoneLoadState"],
  n: number,
): S["ZoneLoad"] => ({
  zone_id: company(50 + n),
  name,
  name_ar: name === "Lac" ? "البحيرة" : name === "La Marsa" ? "المرسى" : "وسط المدينة",
  name_en: name,
  daily_capacity,
  stops,
  load: state,
});
export const LOADS = [
  load("Centre-ville", 8, 40, "ok", 1),
  load("La Marsa", 20, 20, "full", 2),
  load("Lac", 26, 30, "low", 3),
  load("Bardo", 4, null, "none", 4),
];

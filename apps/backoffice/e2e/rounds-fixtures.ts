import type { components } from "@fastgo/contract";
import { ITEM_1, ITEM_2, Z_BARDO, Z_LAC, queue } from "./dispatch-fixtures";

// Fake rounds for the e2e of A07. Typed on the contract. Fake names and Tunisian-format fake phones only.

type S = components["schemas"];
export type Stop = S["RoundStop"];

export const DAY = "2026-12-24";
export const R_LAC = "8a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b3001";
export const R_MARSA = "8a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b3002";
export const DRV_SAMI = "5f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b2001";
export const DRV_HEDI = "5f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b2002";

const window = (from: string, to: string) => ({
  start_at: `${DAY}T${from}:00Z`,
  end_at: `${DAY}T${to}:00Z`,
});
const id = (n: number) => `6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b90${String(n).padStart(2, "0")}`;

export const stop = (n: number, over: Partial<Stop> = {}): Stop => ({
  order_id: id(n),
  leg: "delivery",
  tracking_number: `FG-AAAA-00${String(n).padStart(2, "0")}`.replace(/0/g, "2"),
  state: "waiting",
  place: {
    zone_id: Z_LAC,
    zone_name: `Lac ${n}`,
    point: { lat: 36.83 + n / 1000, lng: 10.23 },
    precision: "pin",
  },
  contact_name: `Client ${n}`,
  window: window("12:00", "14:00"),
  parcel_count: 1,
  ended_at: null,
  ...over,
});

export const driverRef = { driver_id: DRV_SAMI, name: "Sami T.", vehicle_kind: "moto" as const };

/** Four stops, two done, the third running. */
export const LAC: S["Round"] = {
  id: R_LAC,
  name: "Lac",
  start_at: `${DAY}T13:00:00Z`,
  status: "inProgress",
  driver: driverRef,
  recurring_round_id: null,
  revision: 4,
  editable: true,
  stops: [
    stop(1, { state: "done", ended_at: `${DAY}T12:42:00Z`, contact_name: "Karim S." }),
    stop(2, { state: "failed", ended_at: `${DAY}T12:58:00Z`, contact_name: "Rim A." }),
    stop(3, { state: "accepted", contact_name: "Salma T." }),
    stop(4, { state: "waiting", contact_name: "Hedi K." }),
  ],
};

/** Nothing given yet. */
export const MARSA: S["Round"] = {
  id: R_MARSA,
  name: "La Marsa",
  start_at: `${DAY}T15:00:00Z`,
  status: "unassigned",
  driver: null,
  recurring_round_id: null,
  revision: 1,
  editable: true,
  stops: [
    stop(5, { contact_name: "Maison Rim" }),
    stop(6, { contact_name: "Nour H.", window: null }),
    stop(7, { contact_name: "Ali B.", window: window("08:00", "10:00") }),
  ],
};

export const summary = (r: S["Round"]): S["RoundSummary"] => ({
  id: r.id,
  name: r.name,
  start_at: r.start_at,
  status: r.status,
  driver: r.driver,
  recurring_round_id: r.recurring_round_id,
  stop_count: r.stops.filter((s) => s.state !== "gone").length,
  done_count: r.stops.filter((s) => s.state === "done").length,
  waiting_count: r.stops.filter((s) => s.state === "waiting").length,
});

export const driver = (over: Partial<S["RoundDriver"]> = {}): S["RoundDriver"] => ({
  driver_id: DRV_SAMI,
  name: "Sami T.",
  phone: "+21620111222",
  on_duty: true,
  vehicle_kind: "moto",
  active_missions: 1,
  eligible: true,
  refusals: [],
  on_leave: false,
  ...over,
});
export const DRIVERS = {
  items: [
    driver(),
    driver({
      driver_id: DRV_HEDI,
      name: "Hedi M.",
      phone: "+21620333444",
      eligible: false,
      refusals: [{ reason: "zoneNotCovered", stop_count: 3 }],
    }),
  ],
};

export const ITEM_FREE = { ...ITEM_2, round: null };
export const ITEM_ROUNDED = {
  ...ITEM_1,
  round: { id: R_MARSA, name: "La Marsa", start_at: MARSA.start_at },
};
export const QUEUE = queue([ITEM_ROUNDED, ITEM_FREE]);
export const ZONES = {
  items: [
    { zone_id: Z_LAC, center: { lat: 36.83, lng: 10.23 } },
    { zone_id: Z_BARDO, center: { lat: 36.81, lng: 10.13 } },
  ].map((z) => ({ ...z, name: "Zone", name_ar: "Zone", name_en: "Zone", outline: [] })),
};

export const refusal = (
  status: 409 | 422,
  name: string,
  reason: string,
): { status: number; body: unknown } => ({
  status,
  body: {
    error: {
      code: status === 409 ? "STATE_CONFLICT" : "RULE_REFUSED",
      message: "SERVER TEXT, never shown",
      fields: [{ name, reason }],
      trace_id: "tr-e2e",
    },
  },
});

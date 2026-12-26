import type { components } from "@fastgo/contract";

// Fake dispatch answers for the back-office e2e. Typed on the contract. Fake names and Tunisian-format fake phones only.

type Queue = components["schemas"]["DispatchQueue"];
type Item = components["schemas"]["DispatchQueueItem"];
type Driver = components["schemas"]["DispatchDriver"];

export const ORD_1 = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b1001";
export const ORD_2 = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b1002";
export const DRV_OK = "5f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b2001";
export const DRV_CALL = "5f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b2002";
export const DRV_LOST = "5f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b2003";
export const DRV_OFF = "5f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b2004";

const zone = (id: string, name: string) => ({ zone_id: id, zone_name: name });
export const Z_LAC = "7a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0b01";
export const Z_BARDO = "7a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0b02";

export const Z_MARSA = "7a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0b03";

export const ITEM_1: Item = {
  order_id: ORD_1,
  tracking_number: "FG-7K4M-2QXP",
  service: "express",
  leg: "pickup",
  pickup_slot: { start_at: "2026-12-14T08:00:00Z", end_at: "2026-12-14T10:00:00Z" },
  delivery_slot: null,
  departure: zone(Z_LAC, "Lac 2"),
  arrival: zone(Z_BARDO, "Bardo"),
  parcel_count: 2,
  cod_total_millimes: 48500,
  payment_mode: "cashPickup",
  fragile: true,
  bulky: true,
  waiting_since: "2026-12-14T07:00:00Z",
  refusals: 3,
  held_by: null,
  auto_dispatch: null,
  round: null,
};
export const ITEM_2: Item = {
  ...ITEM_1,
  order_id: ORD_2,
  tracking_number: "FG-3WNA-9TZD",
  service: "standard",
  parcel_count: 1,
  cod_total_millimes: 0,
  fragile: false,
  bulky: false,
  refusals: 0,
  departure: zone(Z_BARDO, "Bardo"),
  arrival: zone(Z_LAC, "Lac 2"),
};

export const queue = (items: Item[] = [ITEM_1, ITEM_2], over: Partial<Queue> = {}): Queue => ({
  items,
  next_cursor: null,
  counts: { waiting: items.length, drivers_on_run: 14, drivers_available: 5 },
  refusals_alert_after: 3,
  auto_dispatch_lead_minutes: null,
  auto_dispatch_pause: null,
  ...over,
});

// R501 R503: deliveries to make again, one with the window of the recipient, one without.
export const ITEM_AGAIN: Item = {
  ...ITEM_2,
  order_id: "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b1003",
  tracking_number: "FG-5HRC-4MVD",
  leg: "delivery",
  delivery_slot: { start_at: "2026-12-15T13:00:00Z", end_at: "2026-12-15T15:00:00Z" },
  departure: zone(Z_BARDO, "Bardo"),
  arrival: zone(Z_MARSA, "La Marsa"),
  cod_total_millimes: 32000,
};
export const ITEM_AGAIN_FREE: Item = {
  ...ITEM_AGAIN,
  order_id: "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b1004",
  tracking_number: "FG-8QTB-6NKE",
  delivery_slot: null,
};

const driver = (
  over: Partial<Driver> & { driver_id: string; name: string; phone: string },
): Driver => ({
  on_duty: true,
  last_seen_at: "2026-12-14T07:55:00Z",
  device_platform: "android",
  active_missions: 0,
  vehicle_kind: "moto",
  position_at: "2026-12-14T07:54:00Z",
  cash: null,
  distance_m: null,
  distance_precision: null,
  eligible: true,
  reasons: ["onDuty", "free"],
  ...over,
});

export const D_OK = driver({ driver_id: DRV_OK, name: "Sami T.", phone: "+21620111222" });
export const D_CALL = driver({
  driver_id: DRV_CALL,
  name: "Mehdi K.",
  phone: "+21650333444",
  device_platform: null,
  eligible: false,
  reasons: ["onDuty", "free", "callOnly"],
  vehicle_kind: "scooter",
});
export const D_LOST = driver({
  driver_id: DRV_LOST,
  name: "Nizar B.",
  phone: "+21698555666",
  device_platform: "ios",
  position_at: null,
  eligible: false,
  reasons: ["onDuty", "free", "positionLost"],
  vehicle_kind: null,
});
export const D_OFF = driver({
  driver_id: DRV_OFF,
  name: "Ali R.",
  phone: "+21627777888",
  on_duty: false,
  last_seen_at: null,
  position_at: null,
  eligible: false,
  reasons: ["offDuty", "insuranceExpired"],
  vehicle_kind: "voiture",
});
export const D_LEAVE = driver({
  driver_id: DRV_OK,
  name: "Sami T.",
  phone: "+21620111222",
  reasons: ["onDuty", "free", "onLeave"],
});
export const DRIVERS = { items: [D_OK, D_CALL, D_LOST, D_OFF] };

// R304 D8: a driver whom this mission takes over the merchant ceiling, one whose phone cannot be reached, one with room, one who has not
// handed in. Fake names and phones.
export const OVER_CASH = {
  segment: "b2b" as const,
  held_millimes: 380_000,
  committed_millimes: 0,
  to_collect_millimes: 48_500,
  ceiling_millimes: 400_000,
};
export const D_OVER = driver({
  driver_id: DRV_OK,
  name: "Sami T.",
  phone: "+21620111222",
  cash: OVER_CASH,
  eligible: false,
  reasons: ["onDuty", "free", "cashCeiling"],
});
export const D_OVER_CALL = driver({
  driver_id: DRV_CALL,
  name: "Mehdi K.",
  phone: "+21650333444",
  device_platform: null,
  cash: OVER_CASH,
  eligible: false,
  reasons: ["onDuty", "free", "callOnly", "cashCeiling"],
});
export const D_ROOM = driver({
  driver_id: DRV_LOST,
  name: "Nizar B.",
  phone: "+21698555666",
  cash: { ...OVER_CASH, held_millimes: 120_000 },
});
export const D_NOT_REMITTED = driver({
  driver_id: DRV_OFF,
  name: "Ali R.",
  phone: "+21627777888",
  cash: OVER_CASH,
  eligible: false,
  reasons: ["onDuty", "free", "cashCeiling", "cashNotRemitted"],
});
export const CASH_DRIVERS = { items: [D_OVER, D_OVER_CALL, D_ROOM, D_NOT_REMITTED] };

// R304 D8: a delivery the pickup driver was not offered (over his ceiling with what he already has): he still has the parcels.
export const ITEM_HELD: Item = {
  ...ITEM_AGAIN,
  order_id: "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b1005",
  tracking_number: "FG-2KDM-7PQX",
  held_by: { driver_id: DRV_OK, name: "Sami T." },
};
export const HELD_CASH = { ...OVER_CASH, held_millimes: 330_000, committed_millimes: 50_000 };
export const HELD_DRIVERS = { items: [{ ...D_OVER, cash: HELD_CASH }, D_ROOM] };

export const assignment = (
  driver_id: string,
  via: "app" | "phone",
  kind: components["schemas"]["Assignment"]["kind"] = "pickup",
  order_id: string = ORD_1,
) => ({
  mission_id: "4f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b3001",
  order_id,
  driver_id,
  kind,
  status: via === "app" ? ("proposed" as const) : ("accepted" as const),
  via,
  expires_at: null,
});

export const conflict = (name: string, reason: string) => ({
  status: 409,
  body: {
    error: {
      code: "STATE_CONFLICT",
      message: "SERVER TEXT, never shown",
      fields: [{ name, reason }],
      trace_id: "tr-e2e",
    },
  },
});
export const refused = (reason: string) => ({
  status: 422,
  body: {
    error: {
      code: "RULE_REFUSED",
      message: "SERVER TEXT, never shown",
      fields: [{ name: "driver_id", reason }],
      trace_id: "tr-e2e",
    },
  },
});

// BO-15 XA6: the choices of automatic dispatch for one order, newest first.
type Choice = components["schemas"]["AutoDispatchChoice"];
type Candidate = components["schemas"]["AutoDispatchCandidate"];

const candidate = (
  over: Partial<Candidate> & { driver_id: string; name: string | null },
): Candidate => ({
  result: "excluded",
  reasons: ["onDuty", "free"],
  active_missions: 0,
  distance_m: null,
  distance_precision: null,
  ...over,
});

export const CHOICES: Choice[] = [
  {
    id: "3f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b4002",
    leg: "pickup",
    outcome: "offered",
    decided_at: "2026-12-14T07:40:00Z",
    mission_id: "8a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b6001",
    driver_id: DRV_OK,
    candidates: [
      candidate({
        driver_id: DRV_OK,
        name: "Sami T.",
        result: "chosen",
        distance_m: 1200,
        distance_precision: "pin",
      }),
      candidate({
        driver_id: DRV_LOST,
        name: "Nizar B.",
        result: "eligible",
        reasons: ["onDuty", "busy"],
        active_missions: 1,
        distance_m: 2800,
        distance_precision: "zone",
      }),
      candidate({
        driver_id: DRV_CALL,
        name: null,
        reasons: ["onDuty", "free", "alreadyAsked", "offerPending"],
      }),
    ],
  },
  {
    id: "3f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b4001",
    leg: "pickup",
    outcome: "nobody",
    decided_at: "2026-12-14T07:10:00Z",
    mission_id: null,
    driver_id: null,
    candidates: [
      candidate({ driver_id: DRV_OFF, name: "Ali R.", reasons: ["offDuty", "insuranceExpired"] }),
    ],
  },
];

// BO-15 ZA6: automatic dispatch paused by a person. 09:05 UTC is 10 h 05 in Africa/Tunis, on the day of `TODAY`.
export const PAUSE: components["schemas"]["AutoDispatchPause"] = {
  id: "2f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b7001",
  paused_at: "2026-12-23T09:05:00Z",
  paused_by_name: "Nadia B.",
};

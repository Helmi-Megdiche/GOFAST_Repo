import type { components } from "@fastgo/contract";

// Fake orders for the back-office e2e. Typed on the contract (a field that is missing or extra fails the typecheck). Fake names and
// Tunisian-format fake phones only.

type Order = components["schemas"]["Order"];
type OrderDetail = components["schemas"]["OrderDetail"];

export const ID_A = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a01";
export const ID_B = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a02";
export const ID_C = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a03";

export const ZONE_LAC = "7a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0b01";
export const ZONE_BARDO = "7a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0b02";
export const ZONE_KHADRA = "7a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0b03";

const catalogZone = (id: string, name: string, name_ar: string) => ({
  id,
  name,
  name_ar,
  name_en: name,
  governorate: "Tunis",
  governorate_ar: "تونس",
  governorate_en: "Tunis",
});
/** GET /v1/services as the zone list of A02 reads it. */
export const CATALOG: components["schemas"]["ServiceCatalog"] = {
  offers: [],
  parcel_types: [],
  forbidden_objects: null,
  extras: [],
  terms: {
    quote_validity_minutes: 15,
    claim_report_delay_hours: 48,
    claim_answer_hours: 48,
    promise_express_hours: 12,
    promise_standard_days: 1,
  },
  zones: [
    catalogZone(ZONE_LAC, "Lac 2", "البحيرة 2"),
    catalogZone(ZONE_BARDO, "Bardo", "باردو"),
    catalogZone(ZONE_KHADRA, "Cité El Khadra", "حي الخضراء"),
  ],
};
export const catalogHandler = ({ method, path }: { method: string; path: string }) =>
  method === "GET" && path === "/v1/services" ? { status: 200, body: CATALOG } : undefined;

export const DRIVER_ID = "5d1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0f01";
export const STAFF: components["schemas"]["OrderStaff"] = {
  channel: "web",
  driver: { id: DRIVER_ID, name: "Sami T.", phone: "+21698123456" },
  active_mission: {
    id: "5d1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0f02",
    kind: "delivery",
    status: "accepted",
  },
  hold_reasons: [],
};

const zone = (n: string) => ({
  zone_id: n === "Lac 2" ? ZONE_LAC : ZONE_BARDO,
  zone_name: n,
});
const slot = { start_at: "2026-12-10T08:00:00Z", end_at: "2026-12-10T10:00:00Z" };

export const order = (
  over: Partial<OrderDetail> & { id: string; tracking_number: string },
): OrderDetail => ({
  status: "in_transit",
  service: "express",
  payment_mode: "cashPickup",
  freight_payer: "sender",
  total_millimes: 16660,
  cod_total_millimes: 48500,
  lines: [
    { kind: "base", unit_millimes: 12000, count: 1, millimes: 12000 },
    { kind: "distance", unit_millimes: 3000, count: 1, millimes: 3000 },
    { kind: "vat", unit_millimes: null, count: 1, millimes: null },
  ],
  created_at: "2026-12-10T07:50:00Z",
  eta_at: "2026-12-10T12:40:00Z",
  sender: {
    name: "Yasmine B.",
    phone: "+21620123000",
    address: "Avenue Habib Bourguiba",
    city: "Tunis",
  },
  recipient: {
    name: "Rim A.",
    phone: "+21650123112",
    address: "Lac 2, immeuble Omega",
    city: "Tunis",
  },
  parcels: [
    {
      id: "8b1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0c01",
      index: 1,
      barcode: "FG-R9XT-4MLA-1",
      type: "small",
      weight_declared_g: 2000,
      weight_measured_g: 2100,
      weight_tolerance_g: 500,
      proof_level: "codeOrPhotoWithPosition",
      proof_at: null,
      status: "in_transit",
      attempts: 0,
      cod_millimes: 48500,
    },
    {
      id: "8b1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0c02",
      index: 2,
      barcode: "FG-R9XT-4MLA-2",
      type: "document",
      weight_declared_g: 500,
      weight_measured_g: null,
      weight_tolerance_g: 500,
      proof_level: "codeOrSignatureAndPhoto",
      proof_at: "2026-12-10T11:00:00Z",
      status: "handed_over",
      attempts: 1,
      cod_millimes: 0,
    },
  ],
  loss_reported: false,
  cancel: null,
  cancel_option: { option: "withFee", fee_millimes: 5000 },
  fragile: true,
  address_unconfirmed: false,
  departure: zone("Lac 2"),
  arrival: zone("Bardo"),
  pickup_slot: slot,
  events: [
    { status: "received", at: "2026-12-10T07:50:00Z" },
    { status: "confirmed", at: "2026-12-10T07:51:00Z" },
    { status: "in_transit", at: "2026-12-10T11:40:00Z" },
  ],
  ...over,
});

const { events: _events, ...listFields } = order({ id: ID_A, tracking_number: "FG-R9XT-4MLA" });
void _events;
export const listItem = (
  over: Partial<Order> & { id: string; tracking_number: string },
): Order => ({
  ...listFields,
  ...over,
});

/** An order with no cash on delivery on any parcel (cod_total_millimes = 0). */
export const ORDER_NO_COD = order({
  id: ID_B,
  tracking_number: "FG-7K4M-2QXP",
  cod_total_millimes: 0,
  parcels: order({ id: ID_B, tracking_number: "FG-7K4M-2QXP" }).parcels.map((p) => ({
    ...p,
    cod_millimes: 0,
  })),
});
export const ORDER_A = order({
  id: ID_A,
  tracking_number: "FG-R9XT-4MLA",
  staff: STAFF,
  events: [
    {
      status: "received",
      at: "2026-12-10T07:50:00Z",
      actor: { kind: "customer", name: "Yasmine B." },
    },
    { status: "confirmed", at: "2026-12-10T07:51:00Z", actor: { kind: "system", name: null } },
    { status: "assigned", at: "2026-12-10T08:00:00Z", actor: { kind: "staff", name: "Mehdi K." } },
    // No name: a closed account (R105), or one that never had any.
    { status: "picked_up", at: "2026-12-10T09:30:00Z", actor: { kind: "driver", name: null } },
    {
      status: "in_transit",
      at: "2026-12-10T11:40:00Z",
      actor: { kind: "driver", name: "Sami T." },
    },
  ],
});
export const ITEMS = [
  listItem({ id: ID_A, tracking_number: "FG-R9XT-4MLA" }),
  listItem({
    id: ID_B,
    tracking_number: "FG-7K4M-2QXP",
    status: "received",
    service: "standard",
    payment_mode: "account",
    cod_total_millimes: 0,
    sender: { name: "Amel B.", phone: "+21620123456", address: "Rue de Marseille", city: "Tunis" },
  }),
];
export const LAST_ITEM = listItem({
  id: ID_C,
  tracking_number: "FG-D7WS-3KCN",
  status: "delivered",
  sender: { name: null, phone: null, address: null, city: null },
});

/** An order that waits for an agent (cancel is free). */
export const ORDER_RECEIVED = order({
  id: ID_B,
  tracking_number: "FG-7K4M-2QXP",
  status: "received",
  cancel_option: { option: "free", fee_millimes: null },
  events: [{ status: "received", at: "2026-12-10T07:50:00Z" }],
});
/** The same order once confirmed. */
export const ORDER_CONFIRMED = order({
  id: ID_B,
  tracking_number: "FG-7K4M-2QXP",
  status: "confirmed",
  cancel_option: { option: "free", fee_millimes: null },
  events: [
    { status: "received", at: "2026-12-10T07:50:00Z" },
    { status: "confirmed", at: "2026-12-10T07:51:00Z" },
  ],
});
/** Confirmed, and the driver already arrived: a cancel has a fee (5 000 millimes, as the order says). */
export const ORDER_WITH_FEE = order({
  id: ID_A,
  tracking_number: "FG-R9XT-4MLA",
  status: "assigned",
  cancel_option: { option: "withFee", fee_millimes: 5000 },
});
export const ORDER_CLAIM_ONLY = order({
  id: ID_C,
  tracking_number: "FG-D7WS-3KCN",
  status: "picked_up",
  cancel_option: { option: "claimOnly", fee_millimes: null },
});
export const ORDER_DELIVERED = order({
  id: ID_C,
  tracking_number: "FG-D7WS-3KCN",
  status: "delivered",
  cancel_option: { option: "none", fee_millimes: null },
});
/** Pickup failed: the fee is for the back-office to decide, no amount is on the order. */
export const ORDER_MAY_HAVE_FEE = order({
  id: ID_A,
  tracking_number: "FG-R9XT-4MLA",
  status: "pickup_failed",
  cancel_option: { option: "mayHaveFee", fee_millimes: null },
});

/** A failed pickup (26c-5): the list row as A09 reads it. */
export const failedPickup = (id: string, tracking_number: string, over: Partial<Order> = {}) =>
  listItem({
    id,
    tracking_number,
    status: "pickup_failed",
    cancel_option: { option: "free", fee_millimes: null },
    ...over,
  });

type FailedPickupRow = components["schemas"]["FailedPickup"];

/** BOR5 (R505): a failed pickup whose travel fee waits for a decision, as A09 reads it. */
export const pendingFee = (over: Partial<FailedPickupRow> = {}): FailedPickupRow => ({
  id: "9c1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0e01",
  order_id: ID_B,
  tracking_number: "FG-7K4M-2QXP",
  order_status: "pickup_failed",
  sender_name: "Yasmine B.",
  driver_name: "Sami T.",
  failure: {
    reason_code: "recipientAbsent",
    reason_note: "Boutique fermée à l'heure prévue",
    at: "2026-12-14T09:30:00Z",
    photo_id: "4c1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d01",
  },
  fee: "pending",
  fee_millimes: 5000,
  ...over,
});

/** ZB7: the notes of an order as the API answers them, newest first. The second account holds no name. */
export const NOTES: components["schemas"]["OrderNote"][] = [
  {
    id: "9c1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d02",
    text: "Le client préfère être appelé avant la livraison.\nSonner deux fois.",
    author_name: "Mehdi K.",
    created_at: "2026-12-10T11:05:00Z",
  },
  {
    id: "9c1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d01",
    text: "Colis fragile : " + "référence-sans-espace-".repeat(4),
    author_name: null,
    created_at: "2026-12-10T08:15:00Z",
  },
];

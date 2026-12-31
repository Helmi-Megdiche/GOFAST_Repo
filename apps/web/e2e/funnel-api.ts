import type { components } from "@fastgo/contract";
import { MORNING } from "./morning";
import fixture from "./outlines-fixture.json" with { type: "json" };
import { uuid } from "./contract-fixtures";

/**
 * The API side of W11 to W14 for the api specs (GH-158): the catalog, the zone check and the quote,
 * typed by the contract. The amounts are unlike the mock's, so a mock price on screen is seen.
 * Fake délégations and values only.
 */

type Catalog = components["schemas"]["ServiceCatalog"];
type ZoneCheck = components["schemas"]["ZoneCheck"];
type Quote = components["schemas"]["Quote"];
type QuoteRequest = components["schemas"]["QuoteRequest"];
type Order = components["schemas"]["Order"];
type OrderCreate = components["schemas"]["OrderCreate"];
type Me = components["schemas"]["Me"];
type AddressInput = components["schemas"]["AddressInput"];
type Pin = NonNullable<AddressInput["pin"]>;

/** The fake accounts of the api specs: the contract wants UUIDs. */
export const ACCOUNTS = {
  customer: uuid(101),
  other: uuid(102),
  returnDue: uuid(103),
} as const;

/** GET /v1/me for a customer (a full `Me`). */
export const meFor = (over: Partial<Me> = {}): Me => ({
  account_id: ACCOUNTS.customer,
  user_id: ACCOUNTS.customer,
  kind: "customer",
  role: null,
  contract: null,
  phone_verified: true,
  email_verified: false,
  password_set: true,
  name: "Nour H.",
  phone: "+21620000000",
  email: null,
  google: false,
  locale: "fr",
  notifications: { sms: true, email: false, offers: false },
  suspended: false,
  ...over,
});

export const ORDER_NUMBER = "FG-5A1C-0158";
export const ORDER_ID = uuid(201);

/** The API's answer to POST /v1/orders: the order it just stored, built from the request. */
export function orderFor(body: OrderCreate, over: Partial<Order> = {}): Order {
  const zone = (address: AddressInput) => {
    const id = zoneOf(address);
    return { zone_id: id, zone_name: id === ZONES.marsa ? "La Marsa" : "Bab Bhar" };
  };
  const party = (p: OrderCreate["sender"] | OrderCreate["recipient"]) => ({
    name: p.name,
    phone: p.phone,
    address: p.address.text,
    city: null,
  });
  return {
    id: ORDER_ID,
    tracking_number: ORDER_NUMBER,
    address_unconfirmed: false,
    cod_total_millimes: 0,
    departure: zone(body.sender.address),
    arrival: zone(body.recipient.address),
    pickup_slot: body.sender.slot,
    status: "received",
    service: body.service.code,
    payment_mode: body.payment_mode,
    freight_payer: "sender",
    total_millimes: body.accepted_total_millimes,
    lines: [
      {
        kind: "base",
        unit_millimes: body.accepted_total_millimes,
        count: 1,
        millimes: body.accepted_total_millimes,
      },
    ],
    created_at: MORNING.toISOString(),
    eta_at: null,
    sender: party(body.sender),
    recipient: party(body.recipient),
    parcels: body.parcel.parcels.map((parcel, i) => ({
      id: uuid(300 + i),
      index: i + 1,
      barcode: `BC-${i + 1}`,
      type: body.parcel.type,
      weight_declared_g: parcel.weight_g,
      weight_measured_g: null,
      weight_tolerance_g: 500,
      cod_millimes: 0,
      proof_level: "codeOrPhotoWithPosition",
      proof_at: null,
      status: "to_collect",
      attempts: 0,
    })),
    loss_reported: false,
    cancel: null,
    cancel_option: { option: "free", fee_millimes: null },
    fragile: body.parcel.fragile ?? false,
    ...over,
  };
}

export const ZONES = {
  tunis: "11111111-1111-4111-8111-111111111111",
  marsa: "22222222-2222-4222-8222-222222222222",
  /** The zone check answers out of zone for this one. */
  outside: "33333333-3333-4333-8333-333333333333",
} as const;

export const TOTALS = { express: 17_250, standard: 12_750 } as const;
/** CMD-10: what the fake takes off a quote with any promo code (the plan of a refusal says otherwise). */
export const PROMO_DISCOUNT = 1_250;
const PACKAGING = 2_300;

export const catalog = (over: Partial<Catalog> = {}): Catalog => ({
  offers: [
    {
      code: "express",
      from_price_millimes: 16_400,
      packaging_price_millimes: null,
      cutoff_time: null,
    },
    {
      code: "standard",
      from_price_millimes: 11_800,
      packaging_price_millimes: PACKAGING,
      cutoff_time: null,
    },
  ],
  parcel_types: [{ code: "small", max_weight_g: null, max_side_cm: null }],
  forbidden_objects: null,
  terms: {
    quote_validity_minutes: 15,
    claim_report_delay_hours: 48,
    claim_answer_hours: 48,
    promise_express_hours: 6,
    promise_standard_days: 3,
  },
  extras: [
    { code: "fragile", fee_millimes: 1_100 },
    { code: "declaredValue", fee_millimes: null },
    { code: "retry", fee_millimes: 0 },
    { code: "return", fee_millimes: 5_300 },
    { code: "failedPickup", fee_millimes: 5_200 },
  ],
  zones: [
    {
      id: ZONES.tunis,
      name: "Bab Bhar",
      name_ar: "باب البحر",
      name_en: "Bab Bhar",
      governorate: "Tunis",
      governorate_ar: "تونس",
      governorate_en: "Tunis",
    },
    {
      id: ZONES.marsa,
      name: "La Marsa",
      name_ar: "المرسى",
      name_en: "La Marsa",
      governorate: "Tunis",
      governorate_ar: "تونس",
      governorate_en: "Tunis",
    },
    {
      id: ZONES.outside,
      name: "Zone Test",
      name_ar: "منطقة تجريبية",
      name_en: "Test Zone",
      governorate: "Ariana",
      governorate_ar: "أريانة",
      governorate_en: "Ariana",
    },
  ],
  ...over,
});

type Outlines = components["schemas"]["ZoneOutlines"];

/** The id of a zone of outlines-fixture.json; Bab Bhar and La Marsa keep those of the catalog. */
const mapId = (name: string, index: number) =>
  name === "Bab Bhar" ? ZONES.tunis : name === "La Marsa" ? ZONES.marsa : uuid(400 + index);

type FixtureZone = [string, string, string, keyof typeof fixture.governorates, number[][][][]];

/**
 * FE-10: the 48 délégations of the Grand Tunis, outlines simplified from
 * infra/data/zones/delegations.geojson (© OpenStreetMap contributors, ODbL).
 */
export const mapOutlines = (): Outlines => ({
  items: (fixture.zones as unknown as FixtureZone[]).map(
    ([name, name_ar, name_en, governorate, outline], index) => ({
      id: mapId(name, index),
      name,
      name_ar,
      name_en,
      governorate,
      governorate_ar: fixture.governorates[governorate][0]!,
      governorate_en: fixture.governorates[governorate][1]!,
      outline,
    }),
  ),
});

/** The catalog of the same délégations. */
export const mapCatalog = (): Catalog =>
  catalog({
    zones: mapOutlines().items.map((item) => ({
      id: item.id,
      name: item.name,
      name_ar: item.name_ar,
      name_en: item.name_en,
      governorate: item.governorate,
      governorate_ar: item.governorate_ar,
      governorate_en: item.governorate_en,
    })),
  });

export type QuoteOptions = {
  id?: string;
  total?: number;
  /** The surcharges of the quote (R207), by name; their sum is the surcharge line. */
  surcharges?: NonNullable<Quote["surcharges"]>;
  /** The fees the quote announces (R504, R505); by default those of the catalog below. */
  fees?: Quote["announced_fees"];
  /** D8: the declared value above which the quote asks for the code; by default none. */
  codeThreshold?: number;
  /** R205: how long the quote is good for; today's 15 by default. */
  validityMinutes?: number;
};

let quotes = 0;

/** The API's answer to a quote request: its total is the base line, vat and stamp have no amount. */
export function quoteFor(body: QuoteRequest, options: QuoteOptions = {}): Quote {
  const offer = body.service === "express" ? "express" : "standard";
  const packaging = body.packaging ? PACKAGING * body.parcels.length : 0;
  const surcharges = options.surcharges ?? [];
  const surcharge = surcharges.reduce((sum, item) => sum + item.millimes, 0);
  const rain = surcharges.find((item) => item.code === "rain");
  const discount = body.promo_code ? PROMO_DISCOUNT : 0;
  const total = (options.total ?? TOTALS[offer] + packaging + surcharge) - discount;
  const line = (
    kind: Exclude<Quote["lines"][number]["kind"], "discount">,
    millimes: number | null,
  ) => ({
    kind,
    unit_millimes: millimes,
    count: 1,
    millimes,
  });
  const zone = (address: AddressInput) => {
    const id = zoneOf(address);
    return { zone_id: id, zone_name: id === ZONES.marsa ? "La Marsa" : "Bab Bhar" };
  };
  quotes += 1;
  return {
    id: options.id ?? `00000000-0000-4000-8000-${String(quotes).padStart(12, "0")}`,
    service: body.service,
    parcel_type: body.parcel_type,
    departure: zone(body.departure),
    arrival: zone(body.arrival),
    departure_pinned: Boolean(body.departure.pin),
    arrival_pinned: Boolean(body.arrival.pin),
    parcels: body.parcels,
    packaging: body.packaging,
    fragile: body.fragile,
    lines: [
      line("base", total + discount - packaging - surcharge),
      line("distance", 0),
      line("weight", 0),
      line("options", 0),
      line("packaging", packaging),
      line("surcharge", surcharge),
      { kind: "discount", unit_millimes: -discount || 0, count: 1, millimes: -discount || 0 },
      line("vat", null),
      line("stamp", null),
    ],
    total_millimes: total,
    promo_code: body.promo_code?.replace(/\s+/g, "").toUpperCase() ?? null,
    amount_ht_millimes: null,
    amount_ttc_millimes: null,
    tax_basis: null,
    surcharges,
    surcharge: rain ? { code: "rain", ceiling_millimes: rain.ceiling_millimes } : null,
    announced_fees: options.fees ?? {
      retry_fee_millimes: 0,
      return_fee_millimes: 5_300,
      travel_fee_millimes: 5_200,
    },
    code_value_threshold_millimes: options.codeThreshold ?? null,
    quoted_at: MORNING.toISOString(),
    expires_at: new Date(
      MORNING.getTime() + (options.validityMinutes ?? 15) * 60_000,
    ).toISOString(),
  };
}

/** CMD-02: the fake's délégation of a pin: La Marsa east of this longitude, else Bab Bhar. */
export const PIN_EAST_OF = 10.1812;
export const pinZone = (pin: Pin) => (pin.x > PIN_EAST_OF ? ZONES.marsa : ZONES.tunis);
const zoneOf = (address: AddressInput) =>
  address.zone_id ?? (address.pin ? pinZone(address.pin) : ZONES.tunis);

export const zoneCheck = (zoneId: string): ZoneCheck =>
  zoneId === ZONES.outside
    ? {
        status: "out_of_zone",
        reason: "outOfZone",
        services: [],
        zone_id: null,
        zone_name: null,
      }
    : {
        status: "in_zone",
        reason: null,
        services: ["express", "standard", "scheduled"],
        zone_id: zoneId,
        zone_name: zoneId === ZONES.marsa ? "La Marsa" : "Bab Bhar",
      };

/** The default answer to a funnel call, or null when `key` is another route. */
export function funnelReply(key: string, body: unknown): { status: number; body: unknown } | null {
  if (key === "GET /v1/services") return { status: 200, body: catalog() };
  if (key === "GET /v1/zone-outlines") return { status: 200, body: mapOutlines() };
  // CMD-02: off unless a spec plans places, so the address fields are plain.
  if (key === "POST /v1/address-searches")
    return { status: 200, body: { available: false, suggestions: [] } };
  if (key === "GET /v1/me/balance")
    return { status: 200, body: { return_balance_millimes: 0, amount_due_millimes: 0 } };
  if (key === "POST /v1/zone-checks")
    return { status: 200, body: zoneCheck(zoneOf(body as AddressInput)) };
  if (key === "POST /v1/quotes") return { status: 201, body: quoteFor(body as QuoteRequest) };
  return null;
}

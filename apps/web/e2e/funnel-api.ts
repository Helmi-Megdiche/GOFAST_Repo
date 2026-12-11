import type { components } from "@fastgo/contract";
import { MORNING } from "./helpers";

/**
 * The API side of W11 to W14 for the api specs (GH-158): the catalog, the zone check and the quote,
 * typed by the contract. The amounts are unlike the mock's, so a mock price on screen is seen.
 * Fake délégations and values only.
 */

type Catalog = components["schemas"]["ServiceCatalog"];
type ZoneCheck = components["schemas"]["ZoneCheck"];
type Quote = components["schemas"]["Quote"];
type QuoteRequest = components["schemas"]["QuoteRequest"];

export const ZONES = {
  tunis: "11111111-1111-4111-8111-111111111111",
  marsa: "22222222-2222-4222-8222-222222222222",
  /** The zone check answers out of zone for this one. */
  outside: "33333333-3333-4333-8333-333333333333",
} as const;

export const TOTALS = { express: 17_250, standard: 12_750 } as const;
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
  parcel_types: [{ code: "small", limit: null }],
  extras: [
    { code: "fragile", fee_millimes: 1_100 },
    { code: "declaredValue", fee_millimes: null },
    { code: "retry", fee_millimes: 0 },
    { code: "return", fee_millimes: 5_300 },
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

export type QuoteOptions = {
  id?: string;
  total?: number;
  /** When it is not null the quote has the rain surcharge. */
  surcharge?: number;
};

let quotes = 0;

/** The API's answer to a quote request: its total is the base line, vat and stamp have no amount. */
export function quoteFor(body: QuoteRequest, options: QuoteOptions = {}): Quote {
  const offer = body.service === "express" ? "express" : "standard";
  const packaging = body.packaging ? PACKAGING * body.parcels.length : 0;
  const surcharge = options.surcharge ?? 0;
  const total = options.total ?? TOTALS[offer] + packaging + surcharge;
  const line = (
    kind: Exclude<Quote["lines"][number]["kind"], "discount">,
    millimes: number | null,
  ) => ({
    kind,
    unit_millimes: millimes,
    count: 1,
    millimes,
  });
  const zone = (id: string | undefined) => ({
    zone_id: id ?? ZONES.tunis,
    zone_name: id === ZONES.marsa ? "La Marsa" : "Bab Bhar",
  });
  quotes += 1;
  return {
    id: options.id ?? `00000000-0000-4000-8000-${String(quotes).padStart(12, "0")}`,
    service: body.service,
    parcel_type: body.parcel_type,
    departure: zone(body.departure.zone_id),
    arrival: zone(body.arrival.zone_id),
    departure_pinned: false,
    arrival_pinned: false,
    parcels: body.parcels,
    packaging: body.packaging,
    fragile: body.fragile,
    lines: [
      line("base", total - packaging - surcharge),
      line("distance", 0),
      line("weight", 0),
      line("options", 0),
      line("packaging", packaging),
      line("surcharge", surcharge),
      { kind: "discount", unit_millimes: 0, count: 1, millimes: 0 },
      line("vat", null),
      line("stamp", null),
    ],
    total_millimes: total,
    amount_ht_millimes: null,
    amount_ttc_millimes: null,
    tax_basis: null,
    surcharge: options.surcharge == null ? null : { code: "rain", ceiling_millimes: 3_000 },
    quoted_at: MORNING.toISOString(),
    expires_at: new Date(MORNING.getTime() + 15 * 60_000).toISOString(),
  };
}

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
  if (key === "POST /v1/zone-checks")
    return { status: 200, body: zoneCheck((body as { zone_id: string }).zone_id) };
  if (key === "POST /v1/quotes") return { status: 201, body: quoteFor(body as QuoteRequest) };
  return null;
}

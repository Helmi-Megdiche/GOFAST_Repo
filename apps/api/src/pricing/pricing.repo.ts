import type { ParcelTypeCode, PromoTerms, SurchargeCode, SurchargeTable } from "@fastgo/domain";
import { sql } from "drizzle-orm";
import type { Db, Tx } from "../db/index.ts";
import { pgCode } from "../db/retry.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import type {
  AnnouncedFees,
  SavedQuote,
  OutlineRow,
  PriceList,
  PriceRow,
  PricingStore,
  Promo,
  PromoCustomer,
  ReadQuote,
  Settings,
  HeadOfficeOut,
  StoredQuote,
  ZoneRow,
} from "./pricing.service.ts";

type Raw = Record<string, unknown>;
/** bigint and numeric come back from the driver as strings: millimes stay integers. */
const int = (v: unknown): number => Number(v);
const intOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
/** FE-03: the two limit columns of a parcel type (0162). */
const limitsOf = (s: Raw, type: ParcelTypeCode) => ({
  maxWeightG: intOrNull(s[`parcel_${type}_max_weight_g`]),
  maxSideCm: intOrNull(s[`parcel_${type}_max_side_cm`]),
});

/**
 * Reads and writes of the pricing module. The routes are public, so a call runs without an actor unless a company's grid may be
 * read: `core.quotes` is insert and select only for the app, the reference tables are read only, and the grids are read through
 * `core.price_grid_at` only (the app sees no price row without a staff actor).
 */
export class PricingRepo implements PricingStore<Tx> {
  constructor(private readonly db: Db) {}

  run<T>(fn: (tx: Tx) => Promise<T>, actor?: Actor): Promise<T> {
    return actor ? this.db.withActor(actor, fn) : this.db.withNoActor(fn);
  }

  /** The active délégations, for the picker (never the polygon). */
  async zones(tx: Tx): Promise<ZoneRow[]> {
    const r = await tx.execute(
      sql`select id, name, name_ar, name_en, governorate from core.zones
           where active and governorate is not null order by governorate, name`,
    );
    return (r.rows as Raw[]).map(zoneRow);
  }

  /** FE-10: the rows of `zones`, each with its outline, simplified by about 50 m and rounded to 4 decimals as for the staff map (0081). */
  async outlines(tx: Tx): Promise<OutlineRow[]> {
    const r = await tx.execute(
      sql`select id, name, name_ar, name_en, governorate,
                 public.ST_AsGeoJSON(public.ST_Multi(public.ST_SimplifyPreserveTopology(area::public.geometry, 0.0005)), 4)::jsonb
                   -> 'coordinates' as outline
            from core.zones
           where active and governorate is not null order by governorate, name`,
    );
    return (r.rows as Raw[]).map((z) => ({
      ...zoneRow(z),
      outline: (z.outline as OutlineRow["outline"]) ?? null,
    }));
  }

  /** R201: `core.zone_at` (ST_Covers, active zones, one zone on a shared border). x = longitude. */
  async zoneAt(tx: Tx, pin: { x: number; y: number }): Promise<ZoneRow | null> {
    const r = await tx.execute(
      sql`select z.id, z.name, z.name_ar, z.name_en, z.governorate from core.zones z where z.id = core.zone_at(${pin.x}, ${pin.y})`,
    );
    const row = (r.rows as Raw[])[0];
    return row ? zoneRow(row) : null;
  }

  async activeZone(tx: Tx, id: string): Promise<ZoneRow | null> {
    const r = await tx.execute(
      sql`select id, name, name_ar, name_en, governorate from core.zones where id = ${id} and active`,
    );
    const row = (r.rows as Raw[])[0];
    return row ? zoneRow(row) : null;
  }

  /** FE-12: stored as one object, the point beside the three texts (0204). */
  async headOffice(tx: Tx): Promise<HeadOfficeOut["head_office"]> {
    const r = await tx.execute(sql`select head_office from core.pricing_settings`);
    const stored = (r.rows as Raw[])[0]?.head_office as
      { fr: string; ar: string; en: string; lat: number; lng: number } | null | undefined;
    if (!stored) return null;
    const { fr, ar, en, lat, lng } = stored;
    return { address: { fr, ar, en }, point: { lat, lng } };
  }

  async settingsRow(tx: Tx): Promise<Settings> {
    const r = await tx.execute(sql`select * from core.pricing_settings`);
    const s = (r.rows as Raw[])[0];
    if (!s) throw new Error("core.pricing_settings has no row");
    return {
      distanceMillimes: int(s.distance_millimes),
      weightIncludedG: int(s.weight_included_g),
      weightPerKgMillimes: int(s.weight_per_kg_millimes),
      retryFeeMillimes: int(s.retry_fee_millimes),
      returnFeeMillimes: int(s.return_fee_millimes),
      travelFeeMillimes: int(s.travel_fee_millimes),
      quoteValidityMs: int(s.quote_validity_minutes) * 60_000,
      claimReportDelayHours: int(s.claim_report_delay_hours),
      claimAnswerHours: int(s.claim_answer_hours),
      promiseExpressHours: int(s.promise_express_hours),
      promiseStandardDays: int(s.promise_standard_days),
      maxParcels: int(s.max_parcels),
      maxParcelWeightG: intOrNull(s.max_parcel_weight_g),
      cutoffMinutes: {
        express: intOrNull(s.cutoff_express_time),
        standard: intOrNull(s.cutoff_standard_time),
        scheduled: intOrNull(s.cutoff_scheduled_time),
      },
      parcelLimits: {
        document: limitsOf(s, "document"),
        small: limitsOf(s, "small"),
        medium: limitsOf(s, "medium"),
        large: limitsOf(s, "large"),
      },
      forbiddenObjects: (s.forbidden_objects as Settings["forbiddenObjects"]) ?? null,
      taxBasis: (s.tax_basis as Settings["taxBasis"]) ?? null,
      vatMillimes: intOrNull(s.vat_millimes),
      stampMillimes: intOrNull(s.stamp_millimes),
      fragileFeeMillimes: intOrNull(s.fragile_fee_millimes),
      declaredValueFeeMillimes: intOrNull(s.declared_value_fee_millimes),
      surcharges: surchargeTableOf(s),
      cashCeilingB2bMillimes: int(s.cash_ceiling_b2b_millimes),
    };
  }

  /**
   * R204, R206: the grid in force at `at` for this company (null: the general one), by `core.price_grid_at`: one grid whole, one row per
   * active service and packaging option, the zone's row first. A grid that offers nothing gives one row with no service: its fees stay.
   */
  async priceList(
    tx: Tx,
    at: Date,
    zoneId: string | null,
    company: string | null,
  ): Promise<PriceList> {
    const r = await tx.execute(
      sql`select * from core.price_grid_at(${company}::uuid, ${zoneId}::uuid, ${at.toISOString()}::timestamptz)`,
    );
    return priceListOf(r.rows as Raw[]);
  }

  /** FE-02: the grid of each of these zones, in their order, by `core.price_grid_at` in ONE query. */
  async priceLists(
    tx: Tx,
    at: Date,
    zoneIds: string[],
    company: string | null,
  ): Promise<PriceList[]> {
    const r = await tx.execute(
      sql`select z.id as requested_zone, g.*
            from unnest(${`{${zoneIds.join(",")}}`}::uuid[]) as z(id)
           cross join lateral core.price_grid_at(${company}::uuid, z.id, ${at.toISOString()}::timestamptz) g`,
    );
    const rows = r.rows as Raw[];
    return zoneIds.map((id) => priceListOf(rows.filter((row) => row.requested_zone === id)));
  }

  /** R206: the grid the order was priced on, by `core.price_grid_of_order` (the staff who edit an order). */
  async priceListOfOrder(tx: Tx, orderId: string, zoneId: string | null): Promise<PriceList> {
    const r = await tx.execute(
      sql`select * from core.price_grid_of_order(${orderId}::uuid, ${zoneId}::uuid)`,
    );
    return priceListOf(r.rows as Raw[]);
  }

  /** BO-04: as `createOrder` resolves the customer (`core.phone_order_customer`, which reads the stored role of the caller). */
  async customerCompany(actor: Actor, customerId: string): Promise<string | null | undefined> {
    try {
      const r = await this.db.withActor(actor, (tx) =>
        tx.execute(sql`select core.phone_order_customer(${customerId}::uuid) as c`),
      );
      const c = (r.rows as Raw[])[0]?.c as Raw | null | undefined;
      if (!c) return undefined;
      return c.role === "merchant" ? ((c.company_id as string | null) ?? null) : null;
    } catch (error) {
      if (pgCode(error) === "42501") throw new ApiError("ACCESS_DENIED");
      throw error;
    }
  }

  /** CMD-10: `core.promo_code_for` holds every rule of "may this customer use this code now". */
  async promoFor(tx: Tx, code: string, customer: PromoCustomer, at: Date): Promise<Promo | null> {
    const r = await tx.execute(
      sql`select * from core.promo_code_for(${code}, ${customer.account}::uuid, ${customer.company}::uuid, ${at.toISOString()}::timestamptz)`,
    );
    const p = (r.rows as Raw[])[0];
    return p ? { id: p.id as string, code: p.code as string, terms: termsOf(p) } : null;
  }

  async promoOfOrder(tx: Tx, orderId: string): Promise<PromoTerms | null> {
    const r = await tx.execute(
      sql`select t.* from core.orders o cross join lateral core.promo_terms(o.promo_code_id) t where o.id = ${orderId}::uuid`,
    );
    const p = (r.rows as Raw[])[0];
    return p ? termsOf(p) : null;
  }

  async saveQuote(tx: Tx, q: StoredQuote): Promise<SavedQuote> {
    const saved = await tx.execute(
      sql`insert into core.quotes
            (id, departure_key_hash, arrival_key_hash, service_code, parcel_type, parcels, packaging, fragile,
             declared_value_millimes, departure_zone_id, arrival_zone_id, departure_pinned, arrival_pinned,
             lines, total_millimes, tax_basis, amount_ht_millimes, amount_ttc_millimes, surcharges,
             price_list_valid_from, quoted_at, expires_at, pickup_start_at, promo_code_id)
          values (${q.id}, ${q.departureKeyHash}, ${q.arrivalKeyHash}, ${q.service}, ${q.parcelType},
                  ${JSON.stringify(q.parcels)}::jsonb, ${q.packaging}, ${q.fragile}, ${q.declaredValueMillimes},
                  ${q.departureZoneId}, ${q.arrivalZoneId}, ${q.departurePinned}, ${q.arrivalPinned},
                  ${JSON.stringify(q.lines)}::jsonb, ${q.totalMillimes}, ${q.taxBasis}, ${q.amountHtMillimes},
                  ${q.amountTtcMillimes}, ${JSON.stringify(q.surcharges)}::jsonb,
                  ${q.priceListValidFrom.toISOString()}::timestamptz, ${q.quotedAt.toISOString()}::timestamptz,
                  ${q.expiresAt.toISOString()}::timestamptz, ${q.pickupStartAt?.toISOString() ?? null}::timestamptz,
                  ${q.promo?.id ?? null}::uuid)
          returning retry_fee_millimes, return_fee_millimes, travel_fee_millimes, code_value_threshold_millimes`,
    );
    const row = (saved.rows as Raw[])[0]!;
    return {
      announcedFees: announcedFeesOf(row),
      codeValueThresholdMillimes: intOrNull(row.code_value_threshold_millimes),
    };
  }

  async readQuote(tx: Tx, id: string): Promise<ReadQuote | null> {
    const r = await tx.execute(
      sql`select q.*, dz.name as departure_zone_name, az.name as arrival_zone_name, t.code, t.kind, t.percent, t.amount_millimes,
                 t.max_discount_millimes
            from core.quotes q
            left join lateral core.promo_terms(q.promo_code_id) t on true
            join core.zones dz on dz.id = q.departure_zone_id
            join core.zones az on az.id = q.arrival_zone_id where q.id = ${id}`,
    );
    const q = (r.rows as Raw[])[0];
    if (!q) return null;
    return {
      id: q.id as string,
      departureZoneName: q.departure_zone_name as string,
      arrivalZoneName: q.arrival_zone_name as string,
      departureKeyHash: q.departure_key_hash as string,
      arrivalKeyHash: q.arrival_key_hash as string,
      service: q.service_code as ReadQuote["service"],
      parcelType: q.parcel_type as ReadQuote["parcelType"],
      parcels: q.parcels as ReadQuote["parcels"],
      packaging: Boolean(q.packaging),
      fragile: Boolean(q.fragile),
      declaredValueMillimes: intOrNull(q.declared_value_millimes),
      departureZoneId: q.departure_zone_id as string,
      arrivalZoneId: q.arrival_zone_id as string,
      departurePinned: Boolean(q.departure_pinned),
      arrivalPinned: Boolean(q.arrival_pinned),
      lines: q.lines as ReadQuote["lines"],
      totalMillimes: int(q.total_millimes),
      taxBasis: (q.tax_basis as ReadQuote["taxBasis"]) ?? null,
      amountHtMillimes: intOrNull(q.amount_ht_millimes),
      amountTtcMillimes: intOrNull(q.amount_ttc_millimes),
      surcharges: q.surcharges as ReadQuote["surcharges"],
      pickupStartAt:
        q.pickup_start_at == null ? null : new Date(q.pickup_start_at as string | Date),
      promo: q.promo_code_id
        ? { id: q.promo_code_id as string, code: q.code as string, terms: termsOf(q) }
        : null,
      priceListValidFrom: new Date(q.price_list_valid_from as string | Date),
      announcedFees: announcedFeesOf(q),
      codeValueThresholdMillimes: intOrNull(q.code_value_threshold_millimes),
      quotedAt: new Date(q.quoted_at as string | Date),
      expiresAt: new Date(q.expires_at as string | Date),
    };
  }
}

export const termsOf = (p: Raw): PromoTerms =>
  p.kind === "percent"
    ? {
        kind: "percent",
        percent: int(p.percent),
        maxDiscountMillimes: int(p.max_discount_millimes),
      }
    : { kind: "amount", amountMillimes: int(p.amount_millimes) };

export const announcedFeesOf = (q: Raw): AnnouncedFees => ({
  retry_fee_millimes: int(q.retry_fee_millimes),
  return_fee_millimes: int(q.return_fee_millimes),
  travel_fee_millimes: int(q.travel_fee_millimes),
});

/** The surcharge columns of `core.pricing_settings`, as the domain reads them. */
export const surchargeTableOf = (s: Raw): SurchargeTable => {
  const values = (code: SurchargeCode) => ({
    active: Boolean(s[`${code}_active`]),
    amountMillimes: intOrNull(s[`${code}_surcharge_millimes`]),
    ceilingMillimes: intOrNull(s[`${code}_ceiling_millimes`]),
  });
  return {
    night: {
      ...values("night"),
      startHour: intOrNull(s.night_start_hour),
      endHour: intOrNull(s.night_end_hour),
    },
    rain: values("rain"),
    demand: values("demand"),
  };
};

const priceListOf = (found: Raw[]): PriceList => {
  const head = found[0];
  return {
    id: (head?.list_id as string | undefined) ?? null,
    fees: {
      distanceMillimes: intOrNull(head?.fee_distance),
      weightIncludedG: intOrNull(head?.fee_weight_g),
      weightPerKgMillimes: intOrNull(head?.fee_per_kg),
      fragileFeeMillimes: intOrNull(head?.fee_fragile),
    },
    rows: found
      .filter((p) => p.service !== null)
      .map((p): PriceRow => ({
        serviceCode: p.service as PriceRow["serviceCode"],
        withPackaging: Boolean(p.packaging),
        millimes: intOrNull(p.amount),
        zoneId: (p.zone as string | null) ?? null,
        validFrom: new Date(p.list_valid_from as string | Date),
      })),
  };
};

const zoneRow = (z: Raw): ZoneRow => ({
  id: z.id as string,
  name: z.name as string,
  nameAr: z.name_ar as string,
  nameEn: z.name_en as string,
  governorate: (z.governorate as string | null) ?? null,
});

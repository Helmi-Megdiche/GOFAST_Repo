import { randomUUID } from "node:crypto";
import type { components } from "@fastgo/contract";
import {
  addressPriceKey,
  appliedSurcharges,
  editedSurcharges,
  isStorableTimestamp,
  isQuoteValid,
  MAX_PARCEL_WEIGHT_G,
  MAX_PARCELS,
  normalizePromoCode,
  PRICE_LINES,
  priceLines,
  sumLines,
  surchargeTotal,
  type AppliedSurcharge,
  type ParcelTypeCode,
  type PriceLines,
  type PriceTable,
  type PromoTerms,
  type ServiceCode,
  type SurchargeTable,
} from "@fastgo/domain";
import ar from "@fastgo/i18n/ar";
import en from "@fastgo/i18n/en";
import type { Keys } from "../auth/crypto.ts";
import { ipKey } from "../auth/ip.ts";
import type { RateLimiter } from "../auth/rate-limit.ts";
import { ApiError, type FieldError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { PROVISIONAL } from "../provisional.ts";

type Schemas = components["schemas"];
/**
 * The body as it may arrive: the contract's defaults (`packaging`, `fragile`, `landmark`) are optional
 * on the wire, though the generated type lists them as present.
 */
type AddressIn = Omit<Schemas["AddressInput"], "landmark"> & { landmark?: string };
export type QuoteRequest = Omit<
  Schemas["QuoteRequest"],
  "packaging" | "fragile" | "departure" | "arrival"
> & {
  packaging?: boolean;
  fragile?: boolean;
  departure: AddressIn;
  arrival: AddressIn;
};
export type QuoteOut = Schemas["Quote"];
export type AppliedSurchargeOut = Schemas["AppliedSurcharge"];
export type CatalogOut = Schemas["ServiceCatalog"];
export type ZoneCheckRequest = Schemas["ZoneCheckRequest"];
export type ZoneCheckOut = Schemas["ZoneCheck"];
export type ZoneOutlinesOut = Schemas["ZoneOutlines"];
type LineOut = QuoteOut["lines"][number];

// The four governorates of the zones (migration 0008 CHECK), named as packages/i18n names them (order.address.governorates, approved in #165).
const GOVERNORATE_KEYS = {
  Tunis: "tunis",
  Ariana: "ariana",
  "Ben Arous": "benArous",
  Manouba: "manouba",
} as const;

/** `governorate_ar` and `governorate_en` for a zone; a governorate outside the four keeps its stored name (nothing is invented). */
export function governorateNames(governorate: string | null): {
  governorate_ar: string;
  governorate_en: string;
} {
  const key =
    governorate === null ? undefined : (GOVERNORATE_KEYS as Record<string, string>)[governorate];
  if (key === undefined)
    return { governorate_ar: governorate ?? "", governorate_en: governorate ?? "" };
  const names = (m: typeof en) =>
    (m.order.address.governorates as Record<string, string>)[key] ?? "";
  return { governorate_ar: names(ar), governorate_en: names(en) };
}

/** PROVISIONAL (not in the cahier): the default limit of the two public routes that cost a lookup, per caller (account if signed in, else IP). The setting is PRICING_LIMIT_PER_MINUTE. */
export const PRICING_LIMITS = {
  perIp: { limit: 120, windowMs: 60_000 },
  /** CMD-02, PROVISIONAL (not in the cahier): typing an address sends several searches. */
  addressSearchPerIp: { limit: 60, windowMs: 60_000 },
} as const;

export type ZoneRow = {
  id: string;
  name: string;
  nameAr: string;
  nameEn: string;
  governorate: string | null;
};
/** FE-10: a zone with its shape for the public map (MultiPolygon coordinates, simplified for display); null: none drawn yet. */
export type OutlineRow = ZoneRow & { outline: Schemas["ZoneOutline"]["outline"] };
/** A zone as the public answers name it. */
const zoneOut = (z: ZoneRow) => ({
  id: z.id,
  name: z.name,
  name_ar: z.nameAr,
  name_en: z.nameEn,
  governorate: z.governorate ?? "",
  ...governorateNames(z.governorate),
});
/** Who the price is for (R206): a company, read under this actor. Null or absent: a guest or an individual, on the general grid. */
export type Buyer = { actor: Actor; company: string } | null;
/** A signed-in merchant buys for their company (`accountId`); everyone else for nobody. */
export const buyerOf = (actor: Actor | undefined): Buyer =>
  actor?.role === "merchant" ? { actor, company: actor.accountId } : null;
/** CMD-10: whose limits a promo code is checked against: the company of the order, else the account. Both null: a guest. */
export type PromoCustomer = { account: string | null; company: string | null };
const NOBODY: PromoCustomer = { account: null, company: null };
/** A code a quote may price with (`core.promo_code_for`). */
export type Promo = { id: string; code: string; terms: PromoTerms };
const PROMO_REFUSAL: FieldError = { name: "promo_code", reason: "promoInvalid" };
/** The staff who price a phone order for a customer (BO-04). */
const PRICES_FOR_CUSTOMER: readonly string[] = ["agent", "operations", "admin"];
/** The fees of the grid in force (R204). A null keeps the setting. */
export type GridFees = {
  distanceMillimes: number | null;
  weightIncludedG: number | null;
  weightPerKgMillimes: number | null;
  fragileFeeMillimes: number | null;
};
/** `id`: the grid picked; null when none is in force. */
export type PriceList = { id: string | null; rows: PriceRow[]; fees: GridFees };
/** The settings with the fees of the grid on top of them. */
const withFees = (s: Settings, f: GridFees): Settings => ({
  ...s,
  distanceMillimes: f.distanceMillimes ?? s.distanceMillimes,
  weightIncludedG: f.weightIncludedG ?? s.weightIncludedG,
  weightPerKgMillimes: f.weightPerKgMillimes ?? s.weightPerKgMillimes,
  fragileFeeMillimes: f.fragileFeeMillimes ?? s.fragileFeeMillimes,
});
/** One row of the grid in force. `withPackaging` true is the packaging supplement per parcel; `validFrom` is the grid's. */
export type PriceRow = {
  serviceCode: ServiceCode;
  withPackaging: boolean;
  millimes: number | null;
  zoneId: string | null;
  validFrom: Date;
};
/** `core.pricing_settings`. A null is a value GOFAST has not given. */
export type Settings = {
  distanceMillimes: number;
  weightIncludedG: number;
  weightPerKgMillimes: number;
  retryFeeMillimes: number;
  returnFeeMillimes: number;
  /** R505: the travel fee of a failed pickup the customer caused. */
  travelFeeMillimes: number;
  quoteValidityMs: number;
  /** R801, R804: the times the pages announce (A33). */
  claimReportDelayHours: number;
  claimAnswerHours: number;
  /** FE-02: the delays the offers announce (express: hours after pickup; standard: days). */
  promiseExpressHours: number;
  promiseStandardDays: number;
  maxParcels: number;
  maxParcelWeightG: number | null;
  /** FE-02: the last time to order each offer, in minutes after midnight in Tunis (`scheduled`: the day before). Shown only. */
  cutoffMinutes: Record<ServiceCode, number | null>;
  /** FE-03: the limits of each parcel type; null is no limit. The side is shown only: an order carries no size. */
  parcelLimits: Record<ParcelTypeCode, { maxWeightG: number | null; maxSideCm: number | null }>;
  /** FE-03: what GOFAST does not carry, in the three languages. */
  forbiddenObjects: { fr: string; ar: string; en: string } | null;
  taxBasis: "ttc" | "ht" | null;
  vatMillimes: number | null;
  stampMillimes: number | null;
  fragileFeeMillimes: number | null;
  declaredValueFeeMillimes: number | null;
  /** R207: the night, rain and high-demand surcharges as GOFAST set them. */
  surcharges: SurchargeTable;
  /** GH-187 (R304, team decision #189): the B2B cash ceiling of an order, an admin setting (0023). Default 1 000 DT. */
  cashCeilingB2bMillimes: number;
};
/** FE-03: the heaviest parcel of this type that may be asked for: its own limit, the general one, the technical bound. */
export const maxWeightFor = (s: Settings, parcelType: ParcelTypeCode): number =>
  Math.min(
    s.parcelLimits[parcelType].maxWeightG ?? MAX_PARCEL_WEIGHT_G,
    s.maxParcelWeightG ?? MAX_PARCEL_WEIGHT_G,
    MAX_PARCEL_WEIGHT_G,
  );
/** Minutes after midnight as the contract's "HH:MM". */
const clock = (minutes: number | null): string | null =>
  minutes === null
    ? null
    : `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
/** A quote as it is kept (`core.quotes`): zone ids and keyed hashes, never an address text. */
export type StoredQuote = {
  id: string;
  departureKeyHash: string;
  arrivalKeyHash: string;
  service: ServiceCode;
  parcelType: ParcelTypeCode;
  parcels: { weight_g: number }[];
  packaging: boolean;
  fragile: boolean;
  declaredValueMillimes: number | null;
  departureZoneId: string;
  arrivalZoneId: string;
  departurePinned: boolean;
  arrivalPinned: boolean;
  lines: LineOut[];
  totalMillimes: number;
  taxBasis: "ttc" | "ht" | null;
  amountHtMillimes: number | null;
  amountTtcMillimes: number | null;
  surcharges: AppliedSurchargeOut[];
  /** R207: the pickup slot start the night surcharge was decided for; null: the quote was made without one. */
  pickupStartAt: Date | null;
  /** CMD-10: the code priced in the discount line, with its terms (held with the price, R205); null: none. */
  promo: Promo | null;
  priceListValidFrom: Date;
  quotedAt: Date;
  expiresAt: Date;
};

/** A quote as it is read: the zone names are joined from `core.zones`, they are not stored. */
export type ReadQuote = StoredQuote & {
  departureZoneName: string;
  arrivalZoneName: string;
  announcedFees: AnnouncedFees;
  /** R401 D8: the declared-value threshold the quote was made with; null: none. */
  codeValueThresholdMillimes: number | null;
};
/** R504, R505: the fees that may be added later, as the database kept them with the quote. */
export type AnnouncedFees = components["schemas"]["Quote"]["announced_fees"];

/** What the database writes on a quote from the settings, read back from the saved row. */
export type SavedQuote = Pick<ReadQuote, "announcedFees" | "codeValueThresholdMillimes">;

export type HeadOfficeOut = components["schemas"]["HeadOfficeView"];

/** What the service needs from the database. `Tx` stays opaque here: only the repo knows it. */
export interface PricingStore<Tx = never> {
  /** With an actor when a company's grid may be read: `core.price_grid_at` checks it. */
  run<T>(fn: (tx: Tx) => Promise<T>, actor?: Actor): Promise<T>;
  zones(tx: Tx): Promise<ZoneRow[]>;
  /** The zones of `zones`, in its order, with their outlines. */
  outlines(tx: Tx): Promise<OutlineRow[]>;
  zoneAt(tx: Tx, pin: { x: number; y: number }): Promise<ZoneRow | null>;
  activeZone(tx: Tx, id: string): Promise<ZoneRow | null>;
  settingsRow(tx: Tx): Promise<Settings>;
  /** FE-12: the address and point of the head office, or null. */
  headOffice(tx: Tx): Promise<HeadOfficeOut["head_office"]>;
  priceList(tx: Tx, at: Date, zoneId: string | null, company: string | null): Promise<PriceList>;
  /** The grid of each zone of `zoneIds`, in the same order, read at once. */
  priceLists(tx: Tx, at: Date, zoneIds: string[], company: string | null): Promise<PriceList[]>;
  /** The grid an order was priced on (`core.price_grid_of_order`), for the edit. */
  priceListOfOrder(tx: Tx, orderId: string, zoneId: string | null): Promise<PriceList>;
  /** The company of a customer a staff member prices for (BO-04); null when it has none, undefined when there is no such customer. */
  customerCompany(actor: Actor, customerId: string): Promise<string | null | undefined>;
  /** CMD-10: the code this customer may price with at `at`, or null, whatever the cause. */
  promoFor(tx: Tx, code: string, customer: PromoCustomer, at: Date): Promise<Promo | null>;
  /** CMD-10: the terms of the code an order was made with, whatever its state since; null: no code. */
  promoOfOrder(tx: Tx, orderId: string): Promise<PromoTerms | null>;
  /** Returns the fees the database wrote on the quote. */
  saveQuote(tx: Tx, quote: StoredQuote): Promise<SavedQuote>;
  readQuote(tx: Tx, id: string): Promise<ReadQuote | null>;
}

export type Deps = {
  store: PricingStore;
  keys: Keys;
  limiter: RateLimiter;
  /** The limit of the two lookup routes; defaults to `PRICING_LIMITS.perIp` (120 per minute). */
  limit?: { limit: number; windowMs: number };
  /** The clock: the only source of time of the module. */
  now?: () => Date;
  newId?: () => string;
};
/** `accountId` is set when the caller is signed in: it is then counted by account, not by address (GH-161 point 5). */
export type Ctx = { ip: string; requestId: string; accountId?: string; actor?: Actor };

export const SERVICES: ServiceCode[] = ["express", "standard", "scheduled"];
const PARCEL_TYPES: ParcelTypeCode[] = ["document", "small", "medium", "large"];
const secs = (ms: number) => Math.max(1, Math.ceil(ms / 1000));

type Resolved = { zone: ZoneRow; pinned: boolean };
/** The inputs of a price (the zones are the ones of the quote, never looked up again). */
export type PriceSpec = {
  service: ServiceCode;
  parcelType: ParcelTypeCode;
  parcels: { weight_g: number }[];
  fragile: boolean;
  packaging: boolean;
  departureZoneId: string;
  arrivalZoneId: string;
  /** R205: what the customer was quoted or charged for surcharges. Set, it is used instead of the surcharges in force. */
  heldSurchargeMillimes?: number;
  /** CMD-10: the terms of the promo code of the quote or the order. */
  promo?: PromoTerms | null;
};
export type Priced = {
  lines: LineOut[];
  totalMillimes: number;
  priceListValidFrom: Date;
  /** The grid used: the order keeps it (R206). */
  listId: string | null;
};
/** What `editOrder` asks of the pricing module, bound to its transaction (`PricingService.inTx`). */
export type EditPricing = {
  settings: () => Promise<Settings>;
  /** On the grid the order was priced on (R206). */
  priceAt: (spec: PriceSpec) => Promise<Priced>;
  resolveAddress: (
    a: AddressIn,
  ) => Promise<{ zoneId: string; pinned: boolean } | "outOfZone" | "addressUnconfirmed">;
};
type Grid = Map<string, PriceRow>;
const keyed = (list: PriceList) => ({
  ...list,
  rows: new Map(list.rows.map((r) => [`${r.serviceCode}/${r.withPackaging}`, r])),
});

export class PricingService {
  private readonly now: () => Date;
  private readonly newId: () => string;
  constructor(private readonly d: Deps) {
    this.now = d.now ?? (() => new Date());
    this.newId = d.newId ?? randomUUID;
  }

  private async limit(scope: string, ctx: Ctx): Promise<void> {
    const subject = ctx.accountId ? `account:${ctx.accountId}` : ipKey(ctx.ip);
    const key = `rl:${scope}:${this.d.keys.mac(scope, subject)}`;
    const { limit, windowMs } = this.d.limit ?? PRICING_LIMITS.perIp;
    const r = await this.d.limiter.hit(key, limit, windowMs);
    if (!r.allowed) throw new ApiError("TOO_MANY_ATTEMPTS", [], secs(r.retryAfterMs));
  }

  /** The rows of the grid in force, by `service/withPackaging`, and its fees. */
  private async grid(
    tx: never,
    at: Date,
    zoneId: string | null,
    company: string | null,
  ): Promise<{ id: string | null; rows: Grid; fees: GridFees }> {
    return keyed(await this.d.store.priceList(tx, at, zoneId, company));
  }

  /** A service is offered when it is active (it has a row) and has a base price in force. */
  private offered(grid: Grid): ServiceCode[] {
    return SERVICES.filter((s) => grid.get(`${s}/false`)?.millimes != null).sort();
  }

  /**
   * One offer per service sold in at least one of these grids (one per zone): the lowest base price plus the distance amount of the
   * grid (else the platform's), as a quote of one light parcel with no option adds them; the lowest packaging supplement where sold.
   */
  private offers(
    platform: Settings,
    grids: { rows: Grid; fees: GridFees }[],
  ): CatalogOut["offers"] {
    const lowest = (values: number[]) => (values.length === 0 ? null : Math.min(...values));
    return [...SERVICES].sort().flatMap((code) => {
      const sold = grids.filter((g) => g.rows.get(`${code}/false`)?.millimes != null);
      if (sold.length === 0) return [];
      return [
        {
          code,
          from_price_millimes: lowest(
            sold.map(
              (g) =>
                g.rows.get(`${code}/false`)!.millimes! +
                withFees(platform, g.fees).distanceMillimes,
            ),
          ),
          packaging_price_millimes: lowest(
            sold.flatMap((g) => g.rows.get(`${code}/true`)?.millimes ?? []),
          ),
          cutoff_time: clock(platform.cutoffMinutes[code]),
        },
      ];
    });
  }

  // ---- GET /v1/head-office -------------------------------------------------------------------

  async headOffice(): Promise<HeadOfficeOut> {
    return this.d.store.run(async (tx) => ({ head_office: await this.d.store.headOffice(tx) }));
  }

  // ---- GET /v1/services ----------------------------------------------------------------------

  /** `customerId` as for a quote: the staff see the offers of the grid that will price the phone order (BO-04). */
  async listServices(actor?: Actor, customerId?: string): Promise<CatalogOut> {
    const at = this.now();
    const buyer = await this.quoteBuyer(customerId, actor);
    return this.d.store.run(async (tx) => {
      // #679: one connection per transaction, so one query at a time.
      const zones = await this.d.store.zones(tx);
      const base = await this.d.store.settingsRow(tx);
      const list = await this.grid(tx, at, null, buyer?.company ?? null);
      const settings = withFees(base, list.fees);
      // FE-02 (R204, R206): a price depends on the arrival zone, so "from" is the lowest over the zones.
      const perZone =
        zones.length === 0
          ? [list]
          : (
              await this.d.store.priceLists(
                tx,
                at,
                zones.map((z) => z.id),
                buyer?.company ?? null,
              )
            ).map(keyed);
      return {
        offers: this.offers(base, perZone),
        parcel_types: PARCEL_TYPES.map((code) => ({
          code,
          max_weight_g: base.parcelLimits[code].maxWeightG,
          max_side_cm: base.parcelLimits[code].maxSideCm,
        })),
        forbidden_objects: base.forbiddenObjects,
        extras: [
          { code: "fragile", fee_millimes: settings.fragileFeeMillimes },
          // A declared value is not a price element (R204): the catalog never advertises a fee for it.
          { code: "declaredValue", fee_millimes: null },
          { code: "retry", fee_millimes: settings.retryFeeMillimes },
          { code: "return", fee_millimes: settings.returnFeeMillimes },
          { code: "failedPickup", fee_millimes: settings.travelFeeMillimes },
        ],
        terms: {
          quote_validity_minutes: base.quoteValidityMs / 60_000,
          claim_report_delay_hours: base.claimReportDelayHours,
          claim_answer_hours: base.claimAnswerHours,
          promise_express_hours: base.promiseExpressHours,
          promise_standard_days: base.promiseStandardDays,
        },
        zones: zones.map(zoneOut),
      };
    }, buyer?.actor);
  }

  // ---- GET /v1/zone-outlines -----------------------------------------------------------------

  /** FE-10: the zones of the catalog with their shapes. For display only: a zone check decides whether an address is served (R201). */
  async listZoneOutlines(ctx: Ctx): Promise<ZoneOutlinesOut> {
    await this.limit("zone-outlines-ip", ctx);
    return this.d.store.run(async (tx) => ({
      items: (await this.d.store.outlines(tx)).map((z) => ({ ...zoneOut(z), outline: z.outline })),
    }));
  }

  // ---- POST /v1/zone-checks ------------------------------------------------------------------

  async createZoneCheck(body: ZoneCheckRequest, ctx: Ctx): Promise<ZoneCheckOut> {
    await this.limit("zone-check-ip", ctx);
    const at = this.now();
    const buyer = buyerOf(ctx.actor);
    return this.d.store.run(async (tx) => {
      const zone =
        "pin" in body
          ? await this.d.store.zoneAt(tx, body.pin)
          : await this.d.store.activeZone(tx, body.zone_id);
      if (!zone)
        return {
          status: "out_of_zone",
          zone_id: null,
          zone_name: null,
          services: [],
          reason: "outOfZone",
        };
      const list = await this.grid(tx, at, zone.id, buyer?.company ?? null);
      const services = this.offered(list.rows);
      return { status: "in_zone", zone_id: zone.id, zone_name: zone.name, services, reason: null };
    }, buyer?.actor);
  }

  // ---- POST /v1/quotes -----------------------------------------------------------------------

  /** R201: a pin decides the zone; without one, the picked délégation must be active. */
  private async resolve(
    tx: never,
    a: AddressIn,
  ): Promise<Resolved | "outOfZone" | "addressUnconfirmed"> {
    if (a.pin) {
      const zone = await this.d.store.zoneAt(tx, a.pin);
      return zone ? { zone, pinned: true } : "outOfZone";
    }
    if (a.zone_id) {
      const zone = await this.d.store.activeZone(tx, a.zone_id);
      return zone ? { zone, pinned: false } : "outOfZone";
    }
    return "addressUnconfirmed";
  }

  /**
   * BO-04 (editOrder): the price, the zone and the settings on a transaction the CALLER already holds. A call that waits for a second
   * connection while it holds the first one can block the whole pool (PgBouncer in transaction mode), so the edit never opens one.
   */
  inTx(tx: never, orderId: string): EditPricing {
    return {
      settings: () => this.d.store.settingsRow(tx),
      priceAt: async (spec) => {
        const settings = await this.d.store.settingsRow(tx);
        const list = await this.d.store.priceListOfOrder(tx, orderId, spec.arrivalZoneId);
        // CMD-10: an edit keeps the code of the order, with its terms, stopped or ended since or not.
        const promo = await this.d.store.promoOfOrder(tx, orderId);
        return this.compute(settings, { ...spec, promo }, keyed(list));
      },
      resolveAddress: async (a) => {
        const r = await this.resolve(tx, a);
        return typeof r === "string" ? r : { zoneId: r.zone.id, pinned: r.pinned };
      },
    };
  }

  async createQuote(body: QuoteRequest, ctx: Ctx): Promise<QuoteOut> {
    await this.limit("quote-ip", ctx);
    const buyer = await this.quoteBuyer(body.customer_id, ctx.actor);
    if (body.promo_code === undefined) return this.quote(body, buyer);
    // CMD-10: the wrong codes of a caller are counted (and only they are), so codes cannot be guessed.
    const subject = ctx.accountId ? `account:${ctx.accountId}` : ipKey(ctx.ip);
    const missKey = `rl:promo-miss:${this.d.keys.mac("promo-miss", subject)}`;
    const { limit, windowMs } = PROVISIONAL.promoMissesPerCaller;
    // Counted before the code is read and given back unless it was wrong: many calls at once cannot pass the limit.
    const attempt = await this.d.limiter.hit(missKey, limit, windowMs);
    let wrong = false;
    try {
      if (!attempt.allowed) throw new ApiError("TOO_MANY_ATTEMPTS", [], secs(attempt.retryAfterMs));
      return await this.quote(body, buyer, undefined, promoCustomer(body, buyer, ctx.actor));
    } catch (error) {
      wrong = error instanceof ApiError && error.fields.includes(PROMO_REFUSAL);
      throw error;
    } finally {
      if (!wrong) await this.d.limiter.undo(missKey);
    }
  }

  /**
   * R206, BO-04: whose grid prices a quote. `customer_id` is the staff's (the same as `createOrder`): the company of that customer. Else a
   * signed-in merchant's own company.
   */
  private async quoteBuyer(customerId: string | undefined, actor?: Actor): Promise<Buyer> {
    if (customerId === undefined) return buyerOf(actor);
    if (!actor || !PRICES_FOR_CUSTOMER.includes(actor.role))
      throw new ApiError("VALIDATION_FAILED", [{ name: "customer_id", reason: "staffOnly" }]);
    const company = await this.d.store.customerCompany(actor, customerId);
    if (company === undefined) throw new ApiError("NOT_FOUND");
    return company === null ? null : { actor, company };
  }

  /**
   * The quote of `createQuote` without its per-IP limit, for a caller inside the API that is already signed in (MER5: one quote
   * per line of an import). Never call it for a public request.
   */
  async quote(
    body: QuoteRequest,
    buyer: Buyer = null,
    held?: AppliedSurchargeOut[],
    customer: PromoCustomer = NOBODY,
  ): Promise<QuoteOut> {
    // RV-22: the date-time of the contract also lets through instants that the database cannot store.
    if (body.pickup_start_at != null && !isStorableTimestamp(body.pickup_start_at))
      throw new ApiError("VALIDATION_FAILED", [{ name: "pickup_start_at", reason: "invalid" }]);
    const quotedAt = this.now();
    return this.d.store.run(async (tx) => {
      // 1. The zone of each address (R201), before anything else: no price, no row.
      const [departure, arrival] = [
        await this.resolve(tx, body.departure),
        await this.resolve(tx, body.arrival),
      ];
      const zoneFields: FieldError[] = [];
      if (typeof departure === "string") zoneFields.push({ name: "departure", reason: departure });
      if (typeof arrival === "string") zoneFields.push({ name: "arrival", reason: arrival });
      if (typeof departure === "string" || typeof arrival === "string")
        throw new ApiError("RULE_REFUSED", zoneFields);

      const settings = await this.d.store.settingsRow(tx);

      // 2. The parcels.
      const maxParcels = Math.min(settings.maxParcels, MAX_PARCELS);
      if (body.parcels.length > maxParcels)
        throw new ApiError("RULE_REFUSED", [{ name: "parcels", reason: "tooManyParcels" }]);
      const maxWeight = maxWeightFor(settings, body.parcel_type);
      const heavy: FieldError[] = [];
      body.parcels.forEach((p, i) => {
        if (p.weight_g > maxWeight)
          heavy.push({ name: `parcels.${i}.weight_g`, reason: "tooHeavy" });
      });
      if (heavy.length > 0) throw new ApiError("RULE_REFUSED", heavy);

      // CMD-10: one refusal for every cause (unknown, not usable now, used up, this customer's limit, a contract).
      let promo: Promo | null = null;
      if (body.promo_code !== undefined) {
        const code = normalizePromoCode(body.promo_code);
        promo = code ? await this.d.store.promoFor(tx, code, customer, quotedAt) : null;
        if (!promo) throw new ApiError("RULE_REFUSED", [PROMO_REFUSAL]);
      }

      // 3. and 4. The price on the grid in force at `quotedAt` (R206), with the surcharges in force by name: the night by the pickup slot (R207).
      const surcharges = held ?? appliedOut(settings.surcharges, body.pickup_start_at ?? null);
      const priced = this.compute(
        settings,
        {
          service: body.service,
          parcelType: body.parcel_type,
          parcels: body.parcels.map((p) => ({ weight_g: p.weight_g })),
          fragile: body.fragile ?? false,
          packaging: body.packaging ?? false,
          departureZoneId: departure.zone.id,
          arrivalZoneId: arrival.zone.id,
          heldSurchargeMillimes: totalOf(surcharges),
          promo: promo?.terms ?? null,
        },
        await this.grid(tx, quotedAt, arrival.zone.id, buyer?.company ?? null),
      );
      const packaging = body.packaging ?? false;
      const fragile = body.fragile ?? false;
      const id = this.newId();
      const expiresAt = new Date(quotedAt.getTime() + settings.quoteValidityMs);
      const stored: StoredQuote = {
        id,
        departureKeyHash: this.d.keys.mac(
          "quote-address",
          addressPriceKey({ text: body.departure.text, pin: body.departure.pin ?? null }),
        ),
        arrivalKeyHash: this.d.keys.mac(
          "quote-address",
          addressPriceKey({ text: body.arrival.text, pin: body.arrival.pin ?? null }),
        ),
        service: body.service,
        parcelType: body.parcel_type,
        parcels: body.parcels.map((p) => ({ weight_g: p.weight_g })),
        packaging,
        fragile,
        declaredValueMillimes: body.declared_value_millimes ?? null,
        departureZoneId: departure.zone.id,
        arrivalZoneId: arrival.zone.id,
        departurePinned: departure.pinned,
        arrivalPinned: arrival.pinned,
        lines: priced.lines,
        totalMillimes: priced.totalMillimes,
        taxBasis: settings.taxBasis,
        // No formula for HT and TTC is given yet: both stay null (plan 4b-1).
        amountHtMillimes: null,
        amountTtcMillimes: null,
        surcharges,
        pickupStartAt: body.pickup_start_at ? new Date(body.pickup_start_at) : null,
        promo,
        priceListValidFrom: priced.priceListValidFrom,
        quotedAt,
        expiresAt,
      };
      const saved = await this.d.store.saveQuote(tx, stored);
      return toQuote(stored, departure.zone.name, arrival.zone.name, saved);
    }, buyer?.actor);
  }

  /**
   * The price of `spec` on the grid `list` (R206), by the domain rules. Every price it
   * needs must exist, else 422 `priceUnavailable` with the field. Shared by the quote and by the order's recheck.
   */
  private compute(
    platform: Settings,
    spec: PriceSpec,
    list: { id: string | null; rows: Grid; fees: GridFees },
  ): Priced {
    const settings = withFees(platform, list.fees);
    const grid = list.rows;
    const base = grid.get(`${spec.service}/false`);
    const packagingRow = grid.get(`${spec.service}/true`);
    const missing: FieldError[] = [];
    if (base?.millimes == null) missing.push({ name: "service", reason: "priceUnavailable" });
    if (spec.fragile && settings.fragileFeeMillimes == null)
      missing.push({ name: "fragile", reason: "priceUnavailable" });
    // A declared value is not a price element (R204 has no such line): it is stored, it serves the
    // R802 cap, and it never changes the price.
    if (spec.packaging && packagingRow?.millimes == null)
      missing.push({ name: "packaging", reason: "priceUnavailable" });
    if (missing.length > 0 || base?.millimes == null) throw new ApiError("RULE_REFUSED", missing);

    const row = {
      base: base.millimes,
      vat: settings.vatMillimes ?? 0,
      packaging: packagingRow?.millimes ?? null,
    };
    const table: PriceTable = {
      rows: Object.fromEntries(
        SERVICES.map((s) => [s, Object.fromEntries(PARCEL_TYPES.map((t) => [t, row]))]),
      ) as PriceTable["rows"],
      distance: settings.distanceMillimes,
      // Whole kilograms: the domain counts every started kilogram above the included weight.
      weight: {
        includedKg: Math.floor(settings.weightIncludedG / 1000),
        perKg: settings.weightPerKgMillimes,
      },
      optionsFragile: settings.fragileFeeMillimes ?? 0,
      // A spec carries no pickup slot: with nothing held, no night.
      surcharge: spec.heldSurchargeMillimes ?? totalOf(appliedOut(settings.surcharges, null)),
      promo: spec.promo ?? null,
      stamp: settings.stampMillimes ?? 0,
    };
    const lines = priceLines(
      {
        service: spec.service,
        parcelType: spec.parcelType,
        parcels: spec.parcels.map((p) => ({ weightG: p.weight_g })),
        fragile: spec.fragile,
        packaging: spec.packaging,
        zone: spec.arrivalZoneId,
        from: spec.departureZoneId,
        to: spec.arrivalZoneId,
      },
      table,
    );
    return {
      listId: list.id,
      lines: lineOut(lines, settings),
      totalMillimes: sumLines(lines),
      // R206: the latest start of every row the price used (the base row, and the packaging row when asked).
      priceListValidFrom: new Date(
        Math.max(base.validFrom.getTime(), spec.packaging ? packagingRow!.validFrom.getTime() : 0),
      ),
    };
  }

  /** BO-14: the price of `spec` on a grid the caller already read, stored or not. Writes and reads nothing. */
  priceOn(platform: Settings, spec: PriceSpec, list: PriceList): Priced {
    return this.compute(platform, spec, keyed(list));
  }

  /** GH-22 (R206): what the same inputs cost today. The order compares it with the quote it was made from. */
  async priceAt(spec: PriceSpec, at: Date, buyer: Buyer = null): Promise<Priced> {
    return this.d.store.run(
      async (tx) =>
        this.compute(
          await this.d.store.settingsRow(tx),
          spec,
          await this.grid(tx, at, spec.arrivalZoneId, buyer?.company ?? null),
        ),
      buyer?.actor,
    );
  }

  /** The surcharges of a pickup slot that starts at `pickupStart` (R207), for a caller that holds them over several quotes (MER5: one import). */
  async surchargesFor(pickupStart: string): Promise<AppliedSurchargeOut[]> {
    return this.d.store.run(async (tx) =>
      appliedOut((await this.d.store.settingsRow(tx)).surcharges, pickupStart),
    );
  }

  /** R504, R505: the fees in force, for a caller that announces them over several quotes (MER5: one import). */
  async announcedFees(): Promise<AnnouncedFees> {
    return this.d.store.run(async (tx) => {
      const s = await this.d.store.settingsRow(tx);
      return {
        retry_fee_millimes: s.retryFeeMillimes,
        return_fee_millimes: s.returnFeeMillimes,
        travel_fee_millimes: s.travelFeeMillimes,
      };
    });
  }

  // ---- GET /v1/quotes/{id} -------------------------------------------------------------------

  async getQuote(id: string): Promise<QuoteOut> {
    const at = this.now();
    const stored = await this.d.store.run((tx) => this.d.store.readQuote(tx, id));
    if (!stored) throw new ApiError("NOT_FOUND");
    // R205: valid until the last millisecond before expires_at.
    if (!isQuoteValid({ expiresAt: stored.expiresAt.toISOString() }, at.getTime()))
      throw new ApiError("QUOTE_EXPIRED");
    return toQuote(stored, stored.departureZoneName, stored.arrivalZoneName, stored);
  }
}

/** A staff member prices for their customer (BO-04); a signed-in customer or merchant for itself; anyone else for nobody. */
const promoCustomer = (body: QuoteRequest, buyer: Buyer, actor?: Actor): PromoCustomer => {
  const company = buyer?.company ?? null;
  if (company) return { account: null, company };
  if (body.customer_id !== undefined) return { account: body.customer_id, company: null };
  return { account: actor?.role === "individual" ? actor.userId : null, company: null };
};

const contractShape = (list: AppliedSurcharge[]): AppliedSurchargeOut[] =>
  list.map((s) => ({
    code: s.code,
    millimes: s.amountMillimes,
    // `appliedSurcharges` drops a surcharge without a ceiling.
    ceiling_millimes: s.ceilingMillimes!,
  }));
/** The surcharges of a price for a pickup slot that starts at `pickupStart`, in the contract's shape (the domain decides which apply). */
const appliedOut = (table: SurchargeTable, pickupStart: string | null): AppliedSurchargeOut[] =>
  contractShape(appliedSurcharges(table, pickupStart));
/** The surcharges of an order after an edit (`editedSurcharges` of the domain), from and to the contract's shape. */
export const surchargesAfterEdit = (
  stored: AppliedSurchargeOut[],
  table: SurchargeTable,
  movedStart: string | null,
): AppliedSurchargeOut[] =>
  contractShape(
    editedSurcharges(
      stored.map((s) => ({
        code: s.code,
        amountMillimes: s.millimes,
        ceilingMillimes: s.ceiling_millimes,
      })),
      table,
      movedStart,
    ),
  );
export const totalOf = (list: AppliedSurchargeOut[]): number =>
  surchargeTotal(list.map((s) => ({ amountMillimes: s.millimes })));
/** Deprecated `Quote.surcharge`: the rain entry, else null. */
const rainOf = (list: AppliedSurchargeOut[]): QuoteOut["surcharge"] => {
  const rain = list.find((s) => s.code === "rain");
  return rain ? { code: "rain", ceiling_millimes: rain.ceiling_millimes } : null;
};

/** The contract's lines. VAT and stamp are null until the settings give them. */
function lineOut(lines: PriceLines, settings: Settings): LineOut[] {
  return PRICE_LINES.map((kind): LineOut => {
    const l = lines[kind];
    if (kind === "discount")
      return {
        kind,
        unit_millimes: l.unitMillimes ?? 0,
        count: l.count,
        millimes: l.totalMillimes,
      } as LineOut;
    if (
      (kind === "vat" && settings.vatMillimes == null) ||
      (kind === "stamp" && settings.stampMillimes == null)
    )
      return { kind, unit_millimes: null, count: 1, millimes: null };
    return { kind, unit_millimes: l.unitMillimes, count: l.count, millimes: l.totalMillimes };
  });
}

function toQuote(
  s: StoredQuote,
  departureName: string,
  arrivalName: string,
  saved: SavedQuote,
): QuoteOut {
  return {
    id: s.id,
    service: s.service,
    parcel_type: s.parcelType,
    departure: { zone_id: s.departureZoneId, zone_name: departureName },
    arrival: { zone_id: s.arrivalZoneId, zone_name: arrivalName },
    parcels: s.parcels as QuoteOut["parcels"],
    packaging: s.packaging,
    fragile: s.fragile,
    lines: s.lines,
    total_millimes: s.totalMillimes,
    tax_basis: s.taxBasis,
    amount_ht_millimes: s.amountHtMillimes,
    amount_ttc_millimes: s.amountTtcMillimes,
    promo_code: s.promo?.code ?? null,
    departure_pinned: s.departurePinned,
    arrival_pinned: s.arrivalPinned,
    surcharges: s.surcharges,
    surcharge: rainOf(s.surcharges),
    announced_fees: saved.announcedFees,
    code_value_threshold_millimes: saved.codeValueThresholdMillimes,
    quoted_at: s.quotedAt.toISOString(),
    expires_at: s.expiresAt.toISOString(),
  };
}

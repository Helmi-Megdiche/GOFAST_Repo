import type { components } from "@fastgo/contract";
import type { Catalog, PricingPort, QuoteAnswer, QuoteAsk, ZoneOutline } from "../data/ports";
import { sessionOwner } from "../data/session";
import type { ApiQuoteInfo, DraftQuote } from "../order/draft";
import { isMapPin } from "../order/map-pin";
import type { createApiClient } from "./client";
import { asErrorBody } from "./errors";

type ApiCatalog = components["schemas"]["ServiceCatalog"];
type ApiQuote = components["schemas"]["Quote"];

function toCatalog(data: ApiCatalog): Catalog {
  const fee = (code: ApiCatalog["extras"][number]["code"]) =>
    data.extras.find((extra) => extra.code === code)?.fee_millimes ?? null;
  return {
    offers: data.offers.map((offer) => ({
      code: offer.code,
      fromMillimes: offer.from_price_millimes,
      packagingMillimes: offer.packaging_price_millimes,
      cutoffTime: offer.cutoff_time,
    })),
    parcelTypes: data.parcel_types.map((type) => ({
      code: type.code,
      maxWeightG: type.max_weight_g,
      maxSideCm: type.max_side_cm,
    })),
    forbiddenObjects: data.forbidden_objects,
    declaredValueFeeMillimes: fee("declaredValue"),
    fragileFeeMillimes: fee("fragile"),
    retryFeeMillimes: fee("retry"),
    returnFeeMillimes: fee("return"),
    failedPickupFeeMillimes: fee("failedPickup"),
    terms: {
      quoteValidityMinutes: data.terms.quote_validity_minutes,
      claimReportDelayHours: data.terms.claim_report_delay_hours,
      claimAnswerHours: data.terms.claim_answer_hours,
      // An API older than the site or the app sends neither (a deploy, a rollback).
      promiseExpressHours: data.terms.promise_express_hours ?? null,
      promiseStandardDays: data.terms.promise_standard_days ?? null,
    },
    zones: data.zones.map((zone) => ({
      id: zone.id,
      name: zone.name,
      nameAr: zone.name_ar,
      nameEn: zone.name_en,
      governorate: zone.governorate,
    })),
  };
}

function addressInput(address: QuoteAsk["departure"]) {
  return {
    text: address.text,
    landmark: address.landmark,
    ...(address.pin ? { pin: address.pin } : address.zoneId ? { zone_id: address.zoneId } : {}),
  };
}

/**
 * The API quote in the shape the draft keeps. Its validity is counted from this device's time of the
 * request, so a wrong device clock never reads every new quote as expired (the server answers 410).
 */
function toDraftQuote(data: ApiQuote, ask: QuoteAsk, at: number): DraftQuote {
  const lines: DraftQuote["lines"] = {};
  const unpricedLines: ApiQuoteInfo["unpricedLines"] = [];
  for (const line of data.lines) {
    if (line.millimes === null) unpricedLines.push(line.kind);
    else {
      lines[line.kind] = {
        unitMillimes: line.unit_millimes,
        count: line.count,
        totalMillimes: line.millimes,
      };
    }
  }
  const validity = Date.parse(data.expires_at) - Date.parse(data.quoted_at);
  return {
    id: data.id,
    input: ask.input,
    lines,
    totalMillimes: data.total_millimes,
    // R207: every surcharge by name. A missing list is read as empty (contract).
    surcharges: (data.surcharges ?? []).map((item) => ({
      code: item.code,
      amountMillimes: item.millimes,
      ceilingMillimes: item.ceiling_millimes,
    })),
    quotedAt: new Date(at).toISOString(),
    expiresAt: new Date(at + validity).toISOString(),
    api: {
      departureZoneId: data.departure.zone_id,
      departureZoneName: data.departure.zone_name,
      arrivalZoneId: data.arrival.zone_id,
      arrivalZoneName: data.arrival.zone_name,
      declaredValueMillimes: ask.declaredValueMillimes,
      pickupStartAt: ask.pickupStartAt,
      ...(ask.promoCode ? { promoCode: data.promo_code ?? ask.promoCode } : {}),
      ...(ask.departure.pin ? { departurePin: ask.departure.pin } : {}),
      ...(ask.arrival.pin ? { arrivalPin: ask.arrival.pin } : {}),
      unpricedLines,
      taxBasis: data.tax_basis,
      announcedFees: {
        retryFeeMillimes: data.announced_fees.retry_fee_millimes,
        returnFeeMillimes: data.announced_fees.return_fee_millimes,
        travelFeeMillimes: data.announced_fees.travel_fee_millimes,
      },
      codeValueThresholdMillimes: data.code_value_threshold_millimes,
    },
  };
}

/** The 422 of POST /v1/quotes (contract: one entry per address, or per missing price). */
function quoteRefusal(value: unknown): QuoteAnswer {
  const fields = asErrorBody(value)?.error.fields ?? [];
  if (fields.some((field) => field.name === "promo_code" && field.reason === "promoInvalid"))
    return { status: "promoRefused" };
  const sides: Extract<QuoteAnswer, { status: "zoneRefused" }>["sides"] = {};
  for (const { name, reason } of fields) {
    if (
      (name === "departure" || name === "arrival") &&
      (reason === "outOfZone" || reason === "addressUnconfirmed")
    )
      sides[name] = reason;
  }
  if (Object.keys(sides).length > 0) return { status: "zoneRefused", sides };
  const missing = fields.filter((field) => field.reason === "priceUnavailable");
  if (missing.length > 0)
    return { status: "priceUnavailable", fields: missing.map((field) => field.name) };
  for (const { reason } of fields) {
    if (reason === "tooManyParcels" || reason === "tooHeavy")
      return { status: "parcelsRefused", reason };
  }
  return { status: "unavailable" };
}

/** GH-158: services, zone check and quote from the API. No amount is ever computed here. */
export function createApiPricing(
  client: ReturnType<typeof createApiClient>,
  /** CMD-02: the address search gives up sooner than the rest. */
  searchClient: ReturnType<typeof createApiClient> = client,
): PricingPort {
  let pending: Promise<Catalog | null> | null = null;
  let catalog: Catalog | null = null;
  /** Whose prices `pending` and `catalog` are. */
  let owner: string | null = null;

  let outlines: Promise<ZoneOutline[] | null> | null = null;

  async function readOutlines(): Promise<ZoneOutline[] | null> {
    try {
      const { data, response } = await client.GET("/v1/zone-outlines");
      if (!response.ok || !data) return null;
      return data.items.map((zone) => ({
        id: zone.id,
        name: zone.name,
        nameAr: zone.name_ar,
        nameEn: zone.name_en,
        governorate: zone.governorate,
        governorateAr: zone.governorate_ar,
        governorateEn: zone.governorate_en,
        outline: zone.outline,
      }));
    } catch {
      return null;
    }
  }

  async function read(): Promise<Catalog | null> {
    try {
      const { data, response } = await client.GET("/v1/services", { cache: "no-store" });
      return response.ok && data ? toCatalog(data) : null;
    } catch {
      return null;
    }
  }

  return {
    kind: "api",
    packagingPriced(service) {
      return catalog?.offers.find((offer) => offer.code === service)?.packagingMillimes != null;
    },

    loadCatalog() {
      const who = sessionOwner();
      if (who !== owner) {
        this.forgetCatalog();
        owner = who;
      }
      if (!pending) {
        const request: Promise<Catalog | null> = read().then((found) => {
          // A read that was forgotten meanwhile changes nothing; a failed one is not kept.
          if (pending === request) {
            catalog = found;
            if (!found) pending = null;
          }
          return found;
        });
        pending = request;
      }
      return pending;
    },

    forgetCatalog() {
      pending = null;
      catalog = null;
    },

    loadOutlines() {
      outlines ??= readOutlines().then((found) => {
        if (!found) outlines = null;
        return found;
      });
      return outlines;
    },

    async checkZone(address) {
      const body = address.pin
        ? { pin: address.pin }
        : address.zoneId
          ? { zone_id: address.zoneId }
          : null;
      if (!body) return { status: "unknown" };
      try {
        const { data, response } = await client.POST("/v1/zone-checks", { body });
        if (response.status === 429) return { status: "limited" };
        if (data?.status === "out_of_zone") return { status: "out-of-zone" };
        if (data?.status === "in_zone" && data.zone_id)
          return { status: "in-zone", services: data.services, zone: data.zone_id };
        return { status: "unavailable" };
      } catch {
        return { status: "unavailable" };
      }
    },

    async searchAddresses(text, signal) {
      try {
        // A POST that is never cached: the text is personal data.
        const { data, response } = await searchClient.POST("/v1/address-searches", {
          body: { text },
          cache: "no-store",
          signal,
        });
        if (response.status !== 200 || !data?.available) return { status: "unavailable" };
        return {
          status: "ok",
          suggestions: data.suggestions
            .filter((item) => isMapPin(item.pin))
            .map((item) => ({
              name: item.name,
              area: item.area,
              text: item.text,
              pin: item.pin,
              zoneId: item.zone_id,
            })),
        };
      } catch {
        return { status: "unavailable" };
      }
    },

    async quote(ask, at) {
      try {
        const { data, error, response } = await client.POST("/v1/quotes", {
          body: {
            service: ask.input.service,
            parcel_type: ask.input.parcelType,
            parcels: ask.input.parcels.map((parcel) => ({ weight_g: parcel.weightG })),
            packaging: ask.input.packaging,
            fragile: ask.input.fragile,
            declared_value_millimes: ask.declaredValueMillimes,
            departure: addressInput(ask.departure),
            arrival: addressInput(ask.arrival),
            ...(ask.pickupStartAt ? { pickup_start_at: ask.pickupStartAt } : {}),
            ...(ask.promoCode ? { promo_code: ask.promoCode } : {}),
          },
        });
        if (response.ok && data) return { status: "ok", quote: toDraftQuote(data, ask, at) };
        if (response.status === 429) return { status: ask.promoCode ? "promoLimited" : "limited" };
        return response.status === 422 ? quoteRefusal(error) : { status: "unavailable" };
      } catch {
        return { status: "unavailable" };
      }
    },
  };
}

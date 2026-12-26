import type { ExtraCode, ParcelTypeCode, ServiceCode } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import { createApiClient, type ApiClientOptions } from "../api/client";
import { usesApi } from "../api/domains";
import { createApiPricing } from "../api/pricing";
import { MOCK_TERMS } from "./mock-rules";
import type { Catalog, Terms } from "./ports";
import { getServiceOffers, type ServiceCatalog } from "./services";

/**
 * The catalog of the public pages (GH-164), read on the server. Not `pricingPort()`: its adapter
 * keeps the first catalog for the life of the process, so a new price would never show.
 */

/** `listed: false`: the API does not offer it, so it cannot be ordered. */
export type PublicOffer = ServiceCatalog["offers"][number] & { listed: boolean };
export type PublicCatalog = {
  catalog: Omit<ServiceCatalog, "offers"> & { offers: PublicOffer[] };
  /** ZA4: the times the pages announce; null when the API did not answer (the text then has no number). */
  terms: Terms | null;
  /** The API did not answer: every value is a placeholder. */
  unavailable: boolean;
};

// Technical values, not from the cahier. A good catalog is kept 60 s per server process, so an
// admin price change shows within a minute and every visit is not an API call. A failure is never
// kept. A hung API holds the prices (not the page) for 3 s at most.
const KEEP_MS = 60_000;
const TIMEOUT_MS = 3_000;

const SERVICES: ServiceCode[] = ["express", "standard", "scheduled"];
const PARCEL_TYPES: ParcelTypeCode[] = ["document", "small", "medium", "large"];

// One entry per language sent (Accept-Language): the answer asked for in one is never given for
// another. The adapter inside remembers a good read and forgets a failed one.
const kept = new Map<Locale, { until: number; read: Promise<Catalog | null> }>();

function load(locale: Locale, send: ApiClientOptions["fetch"]): Promise<Catalog | null> {
  const found = kept.get(locale);
  if (found && Date.now() < found.until) return found.read;
  const client = createApiClient({
    locale,
    fetch: send,
    timeoutMs: TIMEOUT_MS,
    clearSessionOn401: false,
  });
  const next = { until: Date.now() + KEEP_MS, read: createApiPricing(client).loadCatalog() };
  kept.set(locale, next);
  void next.read.then((catalog) => {
    if (!catalog && kept.get(locale) === next) kept.delete(locale);
  });
  return next.read;
}

/** The three offers in our order, whatever the API lists or how it sorts them. */
function shown(catalog: Catalog | null): PublicCatalog["catalog"] {
  const fees: Record<ExtraCode, number | null> = {
    fragile: catalog?.fragileFeeMillimes ?? null,
    declaredValue: catalog?.declaredValueFeeMillimes ?? null,
    retry: catalog?.retryFeeMillimes ?? null,
    return: catalog?.returnFeeMillimes ?? null,
    failedPickup: catalog?.failedPickupFeeMillimes ?? null,
  };
  return {
    offers: SERVICES.map((code) => {
      const offer = catalog?.offers.find((item) => item.code === code);
      return {
        code,
        // With no catalog nothing is known about the offer: it shows the placeholder.
        listed: !catalog || offer !== undefined,
        fromPriceMillimes: offer?.fromMillimes ?? null,
        cutoffTime: offer?.cutoffTime ?? null,
      };
    }),
    parcelTypes: PARCEL_TYPES.map((code) => {
      const type = catalog?.parcelTypes.find((item) => item.code === code);
      return { code, maxWeightG: type?.maxWeightG ?? null, maxSideCm: type?.maxSideCm ?? null };
    }),
    forbiddenObjects: catalog?.forbiddenObjects ?? null,
    extras: (Object.keys(fees) as ExtraCode[]).map((code) => ({ code, feeMillimes: fees[code] })),
  };
}

export async function readPublicCatalog({
  locale,
  flag = process.env.NEXT_PUBLIC_API_DOMAINS,
  fetch: send,
}: {
  locale: Locale;
  flag?: string;
  fetch?: ApiClientOptions["fetch"];
}): Promise<PublicCatalog> {
  if (!usesApi("pricing", flag)) {
    const mock = await getServiceOffers();
    return {
      catalog: { ...mock, offers: mock.offers.map((offer) => ({ ...offer, listed: true })) },
      terms: MOCK_TERMS,
      unavailable: false,
    };
  }
  const catalog = await load(locale, send);
  return { catalog: shown(catalog), terms: catalog?.terms ?? null, unavailable: !catalog };
}

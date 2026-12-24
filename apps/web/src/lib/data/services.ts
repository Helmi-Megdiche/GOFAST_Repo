import type { ExtraCode, ParcelTypeCode, ServiceCode } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import { mockDelay } from "./delay";

/**
 * Prices, cut-off times, limits and fees are null until GOFAST sets them: the pages show the
 * placeholder ([PRIX], [HEURE], [LIMITE], [TARIF]) in the active language. Nothing is invented.
 */
export type ServiceCatalog = {
  offers: { code: ServiceCode; fromPriceMillimes: number | null; cutoffTime: string | null }[];
  parcelTypes: { code: ParcelTypeCode; maxWeightG: number | null; maxSideCm: number | null }[];
  forbiddenObjects: Record<Locale, string> | null;
  extras: { code: ExtraCode; feeMillimes: number | null }[];
};

/** Mock of GET /v1/services. */
export async function getServiceOffers(): Promise<ServiceCatalog> {
  await mockDelay(0);
  return {
    offers: [
      { code: "express", fromPriceMillimes: null, cutoffTime: null },
      { code: "standard", fromPriceMillimes: null, cutoffTime: null },
      { code: "scheduled", fromPriceMillimes: null, cutoffTime: null },
    ],
    parcelTypes: [
      { code: "document", maxWeightG: null, maxSideCm: null },
      { code: "small", maxWeightG: null, maxSideCm: null },
      { code: "medium", maxWeightG: null, maxSideCm: null },
      { code: "large", maxWeightG: null, maxSideCm: null },
    ],
    forbiddenObjects: null,
    extras: [
      { code: "fragile", feeMillimes: null },
      { code: "declaredValue", feeMillimes: null },
      { code: "retry", feeMillimes: null },
      { code: "return", feeMillimes: null },
      { code: "failedPickup", feeMillimes: null },
    ],
  };
}

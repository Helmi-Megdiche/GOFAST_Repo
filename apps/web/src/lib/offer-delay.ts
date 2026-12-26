import { useTranslations } from "next-intl";
import type { ServiceCode } from "@fastgo/domain";
import type { Terms } from "@/lib/data/ports";

/**
 * FE-02: the delay an offer announces, with the times of the admin settings (A33); with no terms,
 * a sentence without a number. `cell`: the shorter wording of the tables (scheduled only).
 */
export function useOfferDelay() {
  const o = useTranslations("offers");
  return (code: ServiceCode, terms: Terms | null, cell = false): string => {
    if (code === "scheduled") return o(cell ? "scheduled.delayCell" : "scheduled.delay");
    if (!terms) return o("delayUnknown");
    return code === "express"
      ? o("express.delay", { hours: terms.promiseExpressHours })
      : o("standard.delay", { days: terms.promiseStandardDays });
  };
}

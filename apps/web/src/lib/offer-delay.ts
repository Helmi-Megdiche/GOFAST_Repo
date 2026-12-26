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
    const hours = terms?.promiseExpressHours;
    const days = terms?.promiseStandardDays;
    if (code === "express" && hours != null) return o("express.delay", { hours });
    if (code === "standard" && days != null) return o("standard.delay", { days });
    return o("delayUnknown");
  };
}

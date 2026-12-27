import { useTranslations } from "next-intl";
import type { components } from "@fastgo/contract";

type Catalog = components["schemas"]["ServiceCatalog"];

/** FE-02: the delay an offer announces, with the times of the admin settings (A33), as the website's `useOfferDelay`. */
export function useOfferDelay({ promise_express_hours, promise_standard_days }: Catalog["terms"]) {
  const t = useTranslations("offers");
  return (code: Catalog["offers"][number]["code"]): string =>
    code === "express"
      ? t("express.delay", { hours: promise_express_hours })
      : code === "standard"
        ? t("standard.delay", { days: promise_standard_days })
        : t("scheduled.delay");
}

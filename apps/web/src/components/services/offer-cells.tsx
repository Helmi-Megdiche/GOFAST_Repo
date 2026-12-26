import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Icon } from "@fastgo/ui";
import { PriceValue, TextValue } from "@/components/placeholder-values";
import { cutoffText } from "@/lib/cutoff";
import type { Terms } from "@/lib/data/ports";
import type { PublicOffer } from "@/lib/data/public-catalog";
import { useOfferDelay } from "@/lib/offer-delay";

/** The rows of the offers comparison (W02), in order; `services.rows.<row>` is the label. */
export const OFFER_ROWS = ["delay", "cutoff", "price", "proof", "cod"] as const;
export type OfferRow = (typeof OFFER_ROWS)[number];

/** The value of one row for one offer: shared by the comparison table and the offer page. */
export function OfferCell({
  row,
  offer,
  terms,
}: {
  row: OfferRow;
  offer: PublicOffer;
  terms: Terms | null;
}) {
  const t = useTranslations("services");
  const delay = useOfferDelay();
  const s = useTranslations("order.service");
  const locale = useLocale() as Locale;

  switch (row) {
    case "delay":
      return <>{delay(offer.code, terms, true)}</>;
    case "cutoff": {
      if (offer.cutoffTime === null) return <TextValue value={null} placeholder="time" />;
      const time = <span dir="ltr">{cutoffText(offer.cutoffTime, locale)}</span>;
      // A scheduled delivery is ordered at the latest the day before.
      return offer.code === "scheduled" ? (
        <>{t.rich("cutoffDayBefore", { time: () => time })}</>
      ) : (
        time
      );
    }
    case "price":
      return offer.listed ? (
        <PriceValue millimes={offer.fromPriceMillimes} />
      ) : (
        <>{s("notAvailable")}</>
      );
    case "proof":
      return (
        <>
          <Icon name="check" className="text-success" />
          <span className="sr-only">{t("included")}</span>
        </>
      );
    case "cod":
      return <>{t("merchantsOnly")}</>;
  }
}

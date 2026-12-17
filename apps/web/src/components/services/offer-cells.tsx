import { useTranslations } from "next-intl";
import { Icon } from "@fastgo/ui";
import { PriceValue, TextValue } from "@/components/placeholder-values";
import type { PublicOffer } from "@/lib/data/public-catalog";

/** The rows of the offers comparison (W02), in order; `services.rows.<row>` is the label. */
export const OFFER_ROWS = ["delay", "cutoff", "price", "proof", "cod"] as const;
export type OfferRow = (typeof OFFER_ROWS)[number];

/** The value of one row for one offer: shared by the comparison table and the offer page. */
export function OfferCell({ row, offer }: { row: OfferRow; offer: PublicOffer }) {
  const t = useTranslations("services");
  const o = useTranslations("offers");
  const s = useTranslations("order.service");

  switch (row) {
    case "delay":
      return <>{o(`${offer.code}.delayCell`)}</>;
    case "cutoff":
      return <TextValue value={offer.cutoffTime} placeholder="time" />;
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

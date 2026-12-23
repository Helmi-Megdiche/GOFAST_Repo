"use client";

import { useTranslations } from "next-intl";
import { Icon } from "@fastgo/ui";
import type { ParcelDetail, PriceRefusal } from "@/lib/parcels";
import { DateTime, Money } from "../format";

type Price = NonNullable<ParcelDetail["weight_price"]>;

/** R208 (RA9): where the merchant's answer to the price of the measured weight stands. */
export function WeightPriceState({
  price,
  refusal,
}: {
  price: Price;
  refusal: PriceRefusal | null;
}) {
  const t = useTranslations("backoffice.parcels.price");
  const explain = useTranslations("backoffice.parcels.action.explain");
  const { status, answered_at } = price;
  const newPrice = () => <Money millimes={price.total_millimes} />;

  if (status === "accepted")
    return (
      <p className="flex items-center gap-2 text-sm">
        <Icon name="ok" className="size-4 shrink-0 text-success" />
        <span>
          {t.rich("accepted", {
            amount: newPrice,
            date: () => <DateTime value={answered_at ?? price.asked_at} />,
          })}
        </span>
      </p>
    );

  const refused = status === "refused";
  const since = () => (
    <DateTime value={refused ? (answered_at ?? price.asked_at) : price.asked_at} />
  );
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-orange-border bg-orange-light p-4 text-sm">
      <p className="flex items-start gap-2 font-semibold">
        <Icon name="warn" className="mt-0.5 size-4 shrink-0 text-orange-dark" />
        <span>{t.rich(refused ? "refused" : "pending", { date: since })}</span>
      </p>
      <dl className="grid grid-cols-[repeat(auto-fit,minmax(9rem,1fr))] gap-3 rounded-lg bg-surface p-3">
        <div className="flex flex-col gap-0.5">
          <dt className="text-xs text-muted">{t("oldPrice")}</dt>
          <dd className="text-lg font-semibold text-muted">
            <Money millimes={price.previous_total_millimes} />
          </dd>
        </div>
        <div className="flex flex-col gap-0.5">
          <dt className="text-xs font-semibold text-ink">{t("newPrice")}</dt>
          <dd className="text-xl font-bold text-ink">
            <Money millimes={price.total_millimes} />
          </dd>
        </div>
      </dl>
      <p>
        {refusal === "priceRefusedTaken" || refusal === "priceRefusedOther"
          ? explain(refusal)
          : t(refused ? "refusedHint" : "pendingHint")}
      </p>
    </div>
  );
}

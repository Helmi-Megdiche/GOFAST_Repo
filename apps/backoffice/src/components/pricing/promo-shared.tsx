"use client";

import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Badge, Ltr } from "@fastgo/ui";
import type { PromoCode, PromoCodeState, PromoRefusal } from "@/lib/promo-codes";
import { DateOnly, Money } from "../format";
import { useStepWith } from "../use-step";

export function usePromoStep<T>() {
  const t = useTranslations("backoffice.pricing.promos.errors");
  return useStepWith<T, PromoRefusal>((refusal) => t(refusal));
}

const TONES: Record<PromoCodeState, "warning" | "success" | "info" | "neutral" | "danger"> = {
  draft: "warning",
  scheduled: "info",
  active: "success",
  usedUp: "neutral",
  ended: "neutral",
  stopped: "danger",
};
export function PromoStateBadge({ state }: { state: PromoCodeState }) {
  const t = useTranslations("backoffice.pricing.promos.state");
  return <Badge tone={TONES[state]}>{t(state)}</Badge>;
}

/** "20 %, 5,000 TND maximum", or "3,000 TND". */
export function Discount({ code }: { code: PromoCode }) {
  const t = useTranslations("backoffice.pricing.promos");
  if (code.kind === "amount") return <Money millimes={code.amount_millimes ?? 0} />;
  return (
    <span>
      {t.rich("percentDiscount", {
        percent: () => <Ltr>{t("percentValue", { n: String(code.percent) })}</Ltr>,
        ceiling: () => <Money millimes={code.max_discount_millimes ?? 0} />,
      })}
    </span>
  );
}

export function Period({ code }: { code: Pick<PromoCode, "starts_on" | "ends_on"> }) {
  const t = useTranslations("backoffice.pricing.promos");
  return (
    <span>
      {t.rich("dates", {
        from: () => <DateOnly value={code.starts_on} />,
        to: () => <DateOnly value={code.ends_on} />,
      })}
    </span>
  );
}

/** "12 / 100", left-to-right in every language. */
export function Uses({ code }: { code: PromoCode }) {
  const locale = useLocale() as Locale;
  const format = new Intl.NumberFormat(locale === "ar" ? "en" : locale);
  return <Ltr>{`${format.format(code.uses)} / ${format.format(code.max_uses)}`}</Ltr>;
}

/** The most the code can cost: total uses times the ceiling or the amount, when it is still an exact number. */
export const costOf = (code: PromoCode): number | null => {
  const unit = code.kind === "percent" ? code.max_discount_millimes : code.amount_millimes;
  const cost = (unit ?? 0) * code.max_uses;
  return unit !== null && Number.isSafeInteger(cost) ? cost : null;
};

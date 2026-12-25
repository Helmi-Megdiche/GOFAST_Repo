"use client";

import { useTranslations } from "next-intl";
import { Badge } from "@fastgo/ui";
import type { Quote, QuoteRefusal, QuoteStatus } from "@/lib/merchant-quotes";
import { useStepWith } from "../use-step";

export function useQuoteStep<T>() {
  const t = useTranslations("backoffice.quotes.errors");
  return useStepWith<T, QuoteRefusal>((refusal) => t(refusal));
}

const TONES: Record<QuoteStatus, "warning" | "info" | "success" | "danger" | "neutral"> = {
  draft: "warning",
  approved: "info",
  accepted: "success",
  refused: "danger",
  withdrawn: "neutral",
  contracted: "success",
};

/** The state, and "Expiré" beside it once the last day is over. */
export function QuoteBadges({ quote }: { quote: Pick<Quote, "status" | "expired"> }) {
  const t = useTranslations("backoffice.quotes");
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <Badge tone={TONES[quote.status]}>{t(`status.${quote.status}`)}</Badge>
      {quote.expired ? <Badge tone="danger">{t("expired")}</Badge> : null}
    </span>
  );
}

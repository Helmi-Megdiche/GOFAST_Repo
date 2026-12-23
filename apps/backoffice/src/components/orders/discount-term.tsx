"use client";

import { useTranslations } from "next-intl";
import { Ltr } from "@fastgo/ui";

/** CMD-10: the label of the discount line of an order that has a promo code. */
export function DiscountTerm({ code }: { code: string }) {
  const t = useTranslations("backoffice.orders");
  return <span>{t.rich("discountCode", { code: () => <Ltr mono>{code}</Ltr> })}</span>;
}

"use client";

import { useTranslations } from "next-intl";
import type { components } from "@fastgo/contract";
import { Money } from "../format";

/**
 * R207: one row per surcharge of a price, with its name, amount and ceiling, shown before the price is confirmed (phone order and
 * edit).
 */
export function useSurchargeRows() {
  const t = useTranslations("order.price");
  return (list: components["schemas"]["AppliedSurcharges"]) =>
    list.map((item) => ({
      term: t.rich("lines.surcharge", {
        name: t(`surchargeNames.${item.code}`),
        ceiling: () => <Money millimes={item.ceiling_millimes} />,
      }),
      value: <Money millimes={item.millimes} />,
    }));
}

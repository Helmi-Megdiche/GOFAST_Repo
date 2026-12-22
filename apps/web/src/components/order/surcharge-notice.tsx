"use client";

import { useTranslations } from "next-intl";
import { Alert } from "@fastgo/ui";
import type { AppliedSurcharge } from "@fastgo/domain";
import { Money } from "@/components/money";

/** R207: each surcharge in the price with its name, amount and ceiling ([PLAFOND] while unknown). Nothing when there is none. */
export function SurchargeNotice({ surcharges }: { surcharges: readonly AppliedSurcharge[] }) {
  const t = useTranslations("order.service");
  const price = useTranslations("order.price");
  const p = useTranslations("placeholders");
  if (surcharges.length === 0) return null;
  return (
    <Alert tone="info">
      {surcharges.map((item) => (
        <span key={item.code} className="block">
          {t.rich("surcharge", {
            name: price(`surchargeNames.${item.code}`),
            amount: () => <Money millimes={item.amountMillimes} />,
            ceiling: () =>
              item.ceilingMillimes == null ? (
                p("ceiling")
              ) : (
                <Money millimes={item.ceilingMillimes} />
              ),
          })}
        </span>
      ))}
      <span className="block">{t("surchargeWhy")}</span>
    </Alert>
  );
}

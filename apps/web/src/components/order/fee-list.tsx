"use client";

import { useTranslations } from "next-intl";
import { KeyValue } from "@fastgo/ui";
import { Money } from "@/components/money";

export type AnnouncedFees = {
  retryFeeMillimes: number;
  returnFeeMillimes: number;
  travelFeeMillimes: number;
};

export function FeeText({ millimes, freeWhenZero }: { millimes: number; freeWhenZero: boolean }) {
  const t = useTranslations("order.review.attempts");
  return freeWhenZero && millimes === 0 ? t("free") : <Money millimes={millimes} />;
}

/**
 * The fees that may be added if a pickup or a delivery fails (R504, R505): W15 and the price
 * simulator. `freeReturn`: a return or travel fee of 0 is said "free" (the API), not shown as 0,000.
 */
export function FeeList({ fees, freeReturn }: { fees: AnnouncedFees; freeReturn: boolean }) {
  const t = useTranslations("order.review.attempts");
  const row = (term: string, millimes: number, freeWhenZero: boolean) => ({
    term,
    value: <FeeText millimes={millimes} freeWhenZero={freeWhenZero} />,
  });
  return (
    <KeyValue
      items={[
        row(t("newAttempt"), fees.retryFeeMillimes, true),
        row(t("return"), fees.returnFeeMillimes, freeReturn),
        // R505, T43: announced here, decided by the back-office after a failed pickup.
        row(t("failedPickup"), fees.travelFeeMillimes, freeReturn),
      ]}
    />
  );
}

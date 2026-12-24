import type { ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import { formatKg } from "@fastgo/domain";

/** The limits of a parcel type (FE-03): both, the weight or the side; `fallback` when none is set. */
export function ParcelLimit({
  maxWeightG,
  maxSideCm,
  fallback,
}: {
  maxWeightG: number | null;
  maxSideCm: number | null;
  fallback: ReactNode;
}) {
  const t = useTranslations("services.parcelLimit");
  const locale = useLocale();
  const key =
    maxWeightG !== null
      ? maxSideCm !== null
        ? "both"
        : "weight"
      : maxSideCm !== null
        ? "side"
        : null;
  if (!key) return <>{fallback}</>;
  return (
    <>
      {t.rich(key, {
        kg: () => <span dir="ltr">{formatKg(maxWeightG ?? 0, locale)}</span>,
        cm: () => <span dir="ltr">{maxSideCm}</span>,
      })}
    </>
  );
}

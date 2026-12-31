import { useTranslations } from "next-intl";
import { Ltr } from "@fastgo/ui";
import { splitMinutes } from "@/lib/dashboard";

/** A length of time in minutes and hours, "8 min" or "2 h 05"; the figures stay left to right. */
export function Duration({ minutes }: { minutes: number }) {
  const t = useTranslations("backoffice.orders.list");
  const { hours, minutes: rest } = splitMinutes(minutes);
  return (
    <span className="whitespace-nowrap">
      {t.rich("duration", {
        hours,
        minutes: rest,
        mm: String(rest).padStart(2, "0"),
        n: (chunks) => <Ltr>{chunks}</Ltr>,
      })}
    </span>
  );
}

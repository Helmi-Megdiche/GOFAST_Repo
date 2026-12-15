import { useLocale } from "next-intl";
import {
  formatDate,
  formatDateParts,
  formatMillimes,
  type DateStyle,
  type Locale,
} from "@fastgo/i18n";
import { Ltr } from "@fastgo/ui";
import { dateOnlyToInstant } from "@/lib/drivers";

/** An amount in millimes for the current language, always left-to-right. */
export function Money({ millimes }: { millimes: number }) {
  const locale = useLocale() as Locale;
  return <Ltr>{formatMillimes(millimes, locale)}</Ltr>;
}

/** A UTC instant shown in Africa/Tunis; the time stays left-to-right inside Arabic text. */
export function DateTime({
  value,
  style = "dateTime",
}: {
  value: Date | string | number;
  style?: DateStyle;
}) {
  const locale = useLocale() as Locale;
  const parts = formatDateParts(value, locale, style);
  return (
    <span>
      {parts.map((part, index) =>
        part.ltr ? <Ltr key={index}>{part.text}</Ltr> : <span key={index}>{part.text}</span>,
      )}
    </span>
  );
}

/** A calendar date (YYYY-MM-DD, no time) in the current language, left-to-right. */
export function DateOnly({ value }: { value: string }) {
  const locale = useLocale() as Locale;
  return <Ltr>{formatDate(dateOnlyToInstant(value), locale, "date")}</Ltr>;
}

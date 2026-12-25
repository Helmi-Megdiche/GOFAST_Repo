import { useLocale } from "next-intl";
import { formatDateParts, formatMillimes, type DateStyle } from "@fastgo/i18n";
import { Ltr } from "@fastgo/ui";

/**
 * An amount in millimes, formatted for the current language, always left-to-right. `breakable`: where it is too wide for one line
 * (the app at the phone's largest text size), the currency may go under the number.
 */
export function Money({ millimes, breakable }: { millimes: number; breakable?: boolean }) {
  const locale = useLocale();
  const text = formatMillimes(millimes, locale);
  return <Ltr>{breakable ? text.replace(/\u00a0(?=\D+$)/, " ") : text}</Ltr>;
}

/**
 * A UTC instant shown in Africa/Tunis. The time is always left-to-right; in Arabic the date around
 * it reads in Arabic order (S3), so the day comes before the time.
 */
export function DateTime({
  value,
  style = "dateTime",
}: {
  value: Date | string | number;
  style?: DateStyle;
}) {
  const locale = useLocale();
  const parts = formatDateParts(value, locale, style);
  // One root element: in a flex parent the pieces would otherwise become separate flex items.
  return (
    <span>
      {parts.map((part, index) =>
        part.ltr ? <Ltr key={index}>{part.text}</Ltr> : <span key={index}>{part.text}</span>,
      )}
    </span>
  );
}

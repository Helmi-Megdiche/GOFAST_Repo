import { useLocale } from "use-intl";
import { formatDate, formatDateParts, formatMillimes } from "@fastgo/i18n";
import { Ltr } from "@fastgo/ui";

/** An amount in millimes with the shared helper, always left-to-right. */
export function Money({ millimes }: { millimes: number }) {
  const locale = useLocale();
  return <Ltr>{formatMillimes(millimes, locale)}</Ltr>;
}

/** The time of a UTC instant in Africa/Tunis with the shared helper ("14 h 20" in French), always left-to-right. */
export function Time({ value }: { value: string }) {
  const locale = useLocale();
  return <Ltr>{formatDate(value, locale, "time")}</Ltr>;
}

/** Date and time of a UTC instant in Africa/Tunis; only the time and digits parts are isolated, so Arabic keeps its own order. */
export function DateTime({ value }: { value: string }) {
  const locale = useLocale();
  return (
    <span>
      {formatDateParts(value, locale, "dateTime").map((part, index) =>
        part.ltr ? <Ltr key={index}>{part.text}</Ltr> : <span key={index}>{part.text}</span>,
      )}
    </span>
  );
}

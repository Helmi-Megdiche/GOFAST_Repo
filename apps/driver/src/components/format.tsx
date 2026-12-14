import { useLocale } from "use-intl";
import { formatDate, formatMillimes } from "@fastgo/i18n";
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

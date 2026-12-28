import fr from "./fr";
import en from "./en";
import ar from "./ar";
import type { Locale } from "./locales";

export { BRAND, brandText } from "./brand";
export {
  defaultLocale,
  isLocale,
  isRtl,
  localeDir,
  localeLabels,
  locales,
  switcherOrder,
  type Locale,
} from "./locales";
export { formatMillimes } from "./format/money";
export {
  DISPLAY_TIME_ZONE,
  formatDate,
  formatDateParts,
  joinDateParts,
  formatDayRange,
  formatMonth,
  type DatePart,
  type DateStyle,
} from "./format/date";

/** Shape of every catalog. French is the source: en and ar must have the same keys. */
export type Messages = typeof fr;

export const messages: Record<Locale, Messages> = { fr, en, ar };

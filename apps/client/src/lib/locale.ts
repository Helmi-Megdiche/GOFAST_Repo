import { defaultLocale, isLocale, type Locale } from "@fastgo/i18n";
import { readItem, writeItem } from "./storage";

const LOCALE_KEY = "fg.client.locale";
const WELCOMED_KEY = "fg.client.welcomed";

/** French until the person chooses (R901). */
export function readStoredLocale(): Locale {
  const value = readItem(LOCALE_KEY);
  return isLocale(value) ? value : defaultLocale;
}

export const writeStoredLocale = (locale: Locale): void => writeItem(LOCALE_KEY, locale);

/** AC02 is shown at the first launch only. */
export const wasWelcomed = (): boolean => readItem(WELCOMED_KEY) === "1";
export const setWelcomed = (): void => writeItem(WELCOMED_KEY, "1");

/** The same path in another language. */
export function withLocale(pathname: string, locale: Locale): string {
  const segments = pathname.split("/").filter(Boolean);
  if (isLocale(segments[0])) segments.shift();
  return `/${[locale, ...segments].join("/")}`;
}

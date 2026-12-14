import { defaultLocale, isLocale, type Locale } from "@fastgo/i18n";
import { readItem, writeItem } from "./storage";

/** The language chosen last on this device (AL22). Only the locale code is stored. */
export const LOCALE_STORAGE_KEY = "fg.driver.locale";

export function readStoredLocale(): Locale {
  const value = readItem(LOCALE_STORAGE_KEY);
  return isLocale(value) ? value : defaultLocale;
}

export function writeStoredLocale(locale: Locale): void {
  writeItem(LOCALE_STORAGE_KEY, locale);
}

/** The locale in the first segment of a path, or null when that segment is not one of fr, ar, en. */
export function localeFromPathname(pathname: string): Locale | null {
  const first = pathname.split("/")[1];
  return isLocale(first) ? first : null;
}

/** The same path in another language: the locale segment is replaced, or added when the path has none. */
export function withLocale(pathname: string, locale: Locale): string {
  const segments = pathname.split("/").filter(Boolean);
  if (isLocale(segments[0])) segments.shift();
  return `/${[locale, ...segments].join("/")}`;
}

import type { Locale } from "@fastgo/i18n/locales";

const KB = 1024;
const MB = KB * KB;

/**
 * The size of a file for its row: whole KB (never 0), then MB with one decimal. The unit's text is in
 * the catalogs (`claims.detail.size*`). Latin digits in every language, the decimal mark as amounts
 * write it (packages/i18n format/money.ts).
 */
export function fileSizeOf(bytes: number, locale: Locale): { unit: "kb" | "mb"; value: string } {
  const kb = Math.max(1, Math.round(bytes / KB));
  if (kb < KB) return { unit: "kb", value: String(kb) };
  const mb = (bytes / MB).toFixed(1);
  return { unit: "mb", value: locale === "fr" ? mb.replace(".", ",") : mb };
}

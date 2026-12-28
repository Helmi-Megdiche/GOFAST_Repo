import type { Locale } from "@fastgo/i18n";

/**
 * The font of "عربي" in a language switcher. Elsewhere than on an Arabic page the word takes a small file that
 * holds its letters only (app/fonts.ts), not the whole Arabic font; a letter missing there falls back to that font.
 */
export const arabicLabelFont = (code: string, pageLocale: Locale) =>
  code === "ar" &&
  pageLocale !== "ar" &&
  "font-[family-name:var(--font-inter),var(--font-arabic-switcher),var(--font-arabic),sans-serif]";

"use client";

import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n/locales";
import { fileSizeOf } from "@/lib/account/file-size";

/** "340 Ko", "1,2 Mo": the size of a claim's file in the reader's language. */
export function useFileSize() {
  const t = useTranslations("claims.detail");
  const locale = useLocale() as Locale;
  return (bytes: number) => {
    const { unit, value } = fileSizeOf(bytes, locale);
    return t(unit === "kb" ? "sizeKb" : "sizeMb", { value });
  };
}

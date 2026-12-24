"use client";

import { useTranslations } from "next-intl";
import { ThemeButton } from "@fastgo/ui";

/** The light or dark button (ESP-07) in the language of the page. */
export function ThemeToggle({ compact }: { compact?: boolean }) {
  const t = useTranslations("theme");
  return <ThemeButton toDarkLabel={t("toDark")} toLightLabel={t("toLight")} compact={compact} />;
}

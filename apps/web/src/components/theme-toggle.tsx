"use client";

import { useTranslations } from "next-intl";
import { ThemeButton } from "@fastgo/ui";

/** The light or dark button (ESP-07) in the language of the page. */
export function ThemeToggle({ className }: { className?: string }) {
  const t = useTranslations("theme");
  return (
    <ThemeButton toDarkLabel={t("toDark")} toLightLabel={t("toLight")} className={className} />
  );
}

"use client";

import { useEffect, useRef } from "react";
import { useLocale, useTranslations } from "next-intl";
import { localeLabels, type Locale } from "@fastgo/i18n";
import { Icon } from "@fastgo/ui";
import { LocaleSwitcher } from "./locale-switcher";

/** The languages behind one button, where a phone's header has no room for three (O2). Opens without JavaScript too. */
export function LocaleMenu() {
  const t = useTranslations("languageSwitcher");
  const locale = useLocale() as Locale;
  const menu = useRef<HTMLDetailsElement>(null);

  useEffect(() => {
    const close = (event: Event) => {
      const box = menu.current;
      if (!box?.open) return;
      if (event instanceof KeyboardEvent) {
        if (event.key !== "Escape") return;
        box.querySelector("summary")?.focus();
      } else if (box.contains(event.target as Node)) return;
      box.open = false;
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", close);
    };
  }, []);

  return (
    <details ref={menu} className="group relative">
      <summary className="flex h-11 cursor-pointer list-none items-center gap-1.5 rounded-sm px-2.5 text-xs font-medium [&::-webkit-details-marker]:hidden">
        <Icon name="globe" size="sm" />
        <span className="sr-only">{t("label")}: </span>
        {localeLabels[locale]}
      </summary>
      {/* Not drawn at all while closed: a browser may lay out what a closed menu hides, and load the Arabic label's font. */}
      <div className="absolute end-0 top-full z-30 mt-1 hidden rounded-md group-open:block bg-surface p-2 shadow-card">
        <LocaleSwitcher variant="on-light" />
      </div>
    </details>
  );
}

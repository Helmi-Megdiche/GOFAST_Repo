"use client";

import { useLocale, useTranslations } from "next-intl";
import { localeLabels, switcherOrder, type Locale } from "@fastgo/i18n";
import { cn, LanguageSwitcher } from "@fastgo/ui";
import { arabicLabelFont } from "@/components/arabic-label-font";
import { Link, useRouter } from "@/i18n/navigation";
import { ordersPort } from "@/lib/data";

/**
 * SUI-03 (R903, R904): FR / EN / عربي. A tap saves the language of the link and of the next SMS (PATCH `locale`), then opens the
 * same link in that language. Without JavaScript the anchor still opens `/{lang}/d/{token}` (the page changes, nothing is saved).
 * If saving fails the page still changes language: reading it must not depend on the save.
 */
export function RecipientLanguage({ token, current }: { token: string; current: Locale }) {
  const t = useTranslations("languageSwitcher");
  const router = useRouter();
  const locale = useLocale();
  const href = `/d/${token}` as const;
  return (
    <LanguageSwitcher
      items={switcherOrder.map((code) => ({
        code,
        label: localeLabels[code],
        href: `/${code}${href}`,
      }))}
      current={locale}
      label={t("label")}
      variant="on-light"
      renderLink={(item, { className, children, current: isCurrent }) => (
        <Link
          href={href}
          locale={item.code as Locale}
          lang={item.code}
          hrefLang={item.code}
          aria-current={isCurrent ? "true" : undefined}
          className={cn(className, arabicLabelFont(item.code, locale))}
          onClick={(event) => {
            event.preventDefault();
            const code = item.code as Locale;
            const open = () => router.replace(href, { locale: code });
            if (code === current) return open();
            void ordersPort().updateRecipientLink(token, { locale: code }).then(open, open);
          }}
        >
          {children}
        </Link>
      )}
    />
  );
}

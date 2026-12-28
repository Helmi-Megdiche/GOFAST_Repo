import type { Metadata } from "next";
import type { ReactNode } from "react";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { hasLocale, NextIntlClientProvider } from "next-intl";
import { getMessages, getTranslations, setRequestLocale } from "next-intl/server";
import { localeDir } from "@fastgo/i18n";
import { THEME_SCRIPT, ThemeSync } from "@fastgo/ui";
import { AnswerLost } from "@/components/answer-lost";
import { SessionProvider } from "@/components/session";
import { clientMessages } from "@/i18n/client-messages";
import { routing } from "@/i18n/routing";
import { fontVariables } from "../fonts";
import "../globals.css";

type Props = {
  children: ReactNode;
  params: Promise<{ locale: string }>;
};

export function generateStaticParams() {
  return routing.locales.map((locale) => ({ locale }));
}

export async function generateMetadata({ params }: Pick<Props, "params">): Promise<Metadata> {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) return {};
  const t = await getTranslations({ locale, namespace: "backoffice.meta" });
  // The back-office is never indexed.
  return { title: t("title"), robots: { index: false, follow: false } };
}

export default async function LocaleLayout({ children, params }: Props) {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  setRequestLocale(locale);

  const t = await getTranslations({ locale, namespace: "common" });
  // The nonce of this request's policy (proxy.ts). Reading it also renders every page per request, which a nonce needs.
  const nonce = (await headers()).get("x-nonce") ?? undefined;

  return (
    // The only place where lang and dir are set: dir="rtl" for Arabic, ltr otherwise.
    <html lang={locale} dir={localeDir(locale)} className={fontVariables} suppressHydrationWarning>
      <head>
        {/* Light or dark before the first paint (ESP-07): it writes data-theme on <html>, hence suppressHydrationWarning. */}
        {/* The browser hides the nonce attribute from React, hence suppressHydrationWarning. */}
        <script
          nonce={nonce}
          suppressHydrationWarning
          dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }}
        />
      </head>
      <body>
        <ThemeSync />
        <a
          href="#main"
          className="sr-only focus:not-sr-only focus:fixed focus:start-2 focus:top-2 focus:z-50 focus:rounded-md focus:bg-surface focus:px-4 focus:py-2 focus:text-ink"
        >
          {t("skipToContent")}
        </a>
        <NextIntlClientProvider messages={clientMessages(await getMessages())}>
          <SessionProvider>{children}</SessionProvider>
          <AnswerLost />
        </NextIntlClientProvider>
      </body>
    </html>
  );
}

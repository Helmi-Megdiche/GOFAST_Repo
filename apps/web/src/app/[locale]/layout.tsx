import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { notFound } from "next/navigation";
import { hasLocale, NextIntlClientProvider } from "next-intl";
import { getMessages, getTranslations, setRequestLocale } from "next-intl/server";
import { localeDir } from "@fastgo/i18n";
import { PWA_THEME_COLOR, THEME_SCRIPT, ThemeSync } from "@fastgo/ui";
import { AnswerLost } from "@/components/answer-lost";
import { Backdrop } from "@/components/backdrop";
import { clientMessages } from "@/i18n/client-messages";
import { routing } from "@/i18n/routing";
import { MotionSync } from "@/components/motion-toggle";
import { MOTION_SCRIPT } from "@/lib/motion";
import { SITE_URL } from "@/lib/seo";
import { fontVariables } from "../fonts";
import "../globals.css";

type Props = {
  children: ReactNode;
  /** The slot app/[locale]/@appBridge: empty but on the Shopify page (PRO-08). */
  appBridge: ReactNode;
  params: Promise<{ locale: string }>;
};

export function generateStaticParams() {
  return routing.locales.map((locale) => ({ locale }));
}

export async function generateMetadata({ params }: Pick<Props, "params">): Promise<Metadata> {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) return {};
  const t = await getTranslations({ locale, namespace: "meta" });
  const pwa = await getTranslations({ locale, namespace: "pwa" });
  return {
    metadataBase: new URL(SITE_URL),
    title: t("title"),
    description: t("description"),
    // Installable app (FE-13): one manifest per language, and the iPhone home screen icon and title.
    manifest: `/${locale}/manifest.webmanifest`,
    appleWebApp: { capable: true, title: pwa("shortName"), statusBarStyle: "default" },
    icons: { apple: "/brand/apple-touch-icon.png" },
  };
}

export function generateViewport(): Viewport {
  return { themeColor: PWA_THEME_COLOR };
}

export default async function LocaleLayout({ children, appBridge, params }: Props) {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  setRequestLocale(locale);

  const t = await getTranslations({ locale, namespace: "common" });

  return (
    // The only place where lang and dir are set: dir="rtl" for Arabic, ltr otherwise.
    <html lang={locale} dir={localeDir(locale)} className={fontVariables} suppressHydrationWarning>
      <head>
        {/* Before every other script, as Shopify asks. */}
        {appBridge}
        {/* Light or dark before the first paint (ESP-07): it writes data-theme on <html>, hence suppressHydrationWarning. */}
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT + ";" + MOTION_SCRIPT }} />
      </head>
      <body>
        <Backdrop />
        <ThemeSync />
        <MotionSync />
        <a
          href="#main"
          className="sr-only focus:not-sr-only focus:fixed focus:start-2 focus:top-2 focus:z-50 focus:rounded-md focus:bg-surface focus:px-4 focus:py-2 focus:text-ink"
        >
          {t("skipToContent")}
        </a>
        <NextIntlClientProvider messages={clientMessages(await getMessages())}>
          {/* Header, footer and <main id="main"> come from the route-group layouts: (site) and (cmd). */}
          {children}
          <AnswerLost />
        </NextIntlClientProvider>
      </body>
    </html>
  );
}

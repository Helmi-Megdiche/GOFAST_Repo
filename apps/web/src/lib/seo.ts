import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { locales, type Locale, type Messages } from "@fastgo/i18n";

/**
 * Public site address. The domain is not decided: set NEXT_PUBLIC_SITE_URL in .env.local
 * (see .env.example). Used to turn the relative canonical and hreflang links into absolute ones.
 */
export const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";

export type PageKey = keyof Messages["meta"]["pages"];

/**
 * Title, description, canonical link and hreflang alternates per page and language. The sitemap,
 * robots.txt and JSON-LD are in `seo-routes.ts`, `app/sitemap.ts`, `app/robots.ts` and `json-ld.ts`
 * (FE-08). `path` starts with "/" ("" for the home page). A page with a fixed text gives `key`; a
 * city or offer page gives its own `title` and `description` (from `meta.cityPage`, `meta.offerPage`).
 */
export async function pageMetadata({
  locale,
  path,
  key,
  title,
  description,
  noindex,
}: {
  locale: Locale;
  path: string;
  key?: PageKey;
  title?: string;
  description?: string;
  /** Pages that only say "coming soon". */
  noindex?: boolean;
}): Promise<Metadata> {
  const t = await getTranslations({ locale, namespace: "meta" });
  const url = (code: Locale) => `/${code}${path}`;

  return {
    title: title ?? (key ? t(`pages.${key}.title`) : undefined),
    description: description ?? (key ? t(`pages.${key}.description`) : undefined),
    alternates: {
      canonical: url(locale),
      languages: {
        ...Object.fromEntries(locales.map((code) => [code, url(code)])),
        "x-default": url("fr"),
      },
    },
    robots: noindex ? { index: false, follow: false } : undefined,
  };
}

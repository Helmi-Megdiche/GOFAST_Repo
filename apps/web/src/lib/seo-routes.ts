import type { MetadataRoute } from "next";
import { locales, type Locale } from "@fastgo/i18n";

/**
 * Source of truth of the public, indexable pages (FE-08): the sitemap is built from it, and the
 * legal page reads LEGAL_DOCS. `""` is the home page. Pure: no Next runtime, no env.
 */
export const INDEXABLE_PATHS = [
  "",
  "/services",
  "/zones",
  "/commercants",
  "/suivi",
  "/aide",
  "/contact",
  "/livreur",
  "/installer",
] as const;

/** Legal documents under /legal/[slug]. `key` is the `meta.pages` and `legal.docs` catalog key. */
export const LEGAL_DOCS = [
  { slug: "cgv", key: "cgv" },
  { slug: "confidentialite", key: "privacy" },
  { slug: "mentions-legales", key: "notice" },
  { slug: "cookies", key: "cookies" },
] as const;

/** Account, order flow, recipient link, sign-in and dev pages: never listed, disallowed in robots. */
export const PRIVATE_PREFIXES = [
  "/compte",
  "/commander",
  "/pro",
  "/d/",
  "/code",
  "/mot-de-passe",
  "/connexion",
  "/inscription",
  "/google-telephone",
  "/dev",
] as const;

const DEFAULT_LOCALE: Locale = "fr";

function trimSlash(url: string) {
  return url.replace(/\/+$/, "");
}

/** One entry per page and language; each carries every language (hreflang) and x-default = fr. */
export function buildSitemapEntries(siteUrl: string): MetadataRoute.Sitemap {
  const base = trimSlash(siteUrl);
  const paths = [...INDEXABLE_PATHS, ...LEGAL_DOCS.map((doc) => `/legal/${doc.slug}`)];
  return paths.flatMap((path) => {
    const url = (locale: Locale) => `${base}/${locale}${path}`;
    const languages = {
      ...Object.fromEntries(locales.map((locale) => [locale, url(locale)])),
      "x-default": url(DEFAULT_LOCALE),
    };
    return locales.map((locale) => ({ url: url(locale), alternates: { languages } }));
  });
}

/** Search engines may index only with the flag on AND a real public address (never localhost/.invalid). */
export function indexingEnabled({ flag, siteUrl }: { flag?: string; siteUrl?: string }): boolean {
  if (flag !== "on" || !siteUrl) return false;
  try {
    const host = new URL(siteUrl).hostname;
    return !(
      host === "localhost" ||
      host === "127.0.0.1" ||
      host.endsWith(".invalid") ||
      host.endsWith(".localhost")
    );
  } catch {
    return false;
  }
}

export function buildRobotsRules({
  siteUrl,
  indexing,
}: {
  siteUrl: string;
  indexing: boolean;
}): MetadataRoute.Robots {
  if (!indexing) return { rules: [{ userAgent: "*", disallow: "/" }] };
  return {
    rules: [
      {
        userAgent: "*",
        allow: "/",
        disallow: locales.flatMap((locale) =>
          PRIVATE_PREFIXES.map((prefix) => `/${locale}${prefix}`),
        ),
      },
    ],
    sitemap: `${trimSlash(siteUrl)}/sitemap.xml`,
  };
}

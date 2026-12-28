import { BRAND } from "@fastgo/i18n/brand";
import type { Locale } from "@fastgo/i18n";

/** Brand name is not a translated text. No address, phone, tax id, hours or prices: they wait on GOFAST. */
const NAME = BRAND.name;
const LOGO_PATH = "/brand/logo-light.svg";

type Node = {
  "@type": "Organization" | "WebSite" | "Service" | "BreadcrumbList";
  [key: string]: unknown;
};
type Crumb = { name: string; path: string };

/** Organization and WebSite for the home page (FE-08). */
export function buildHomeJsonLd({ siteUrl, locale }: { siteUrl: string; locale: Locale }) {
  const base = siteUrl.replace(/\/+$/, "");
  const graph: Node[] = [
    { "@type": "Organization", name: NAME, url: base, logo: `${base}${LOGO_PATH}` },
    { "@type": "WebSite", name: NAME, url: `${base}/${locale}`, inLanguage: locale },
  ];
  return { "@context": "https://schema.org", "@graph": graph } as {
    "@context": string;
    "@graph": Node[];
  };
}

function trim(siteUrl: string) {
  return siteUrl.replace(/\/+$/, "");
}

function pageGraph(nodes: Node[]) {
  return { "@context": "https://schema.org", "@graph": nodes } as {
    "@context": string;
    "@graph": Node[];
  };
}

function provider(base: string) {
  return { "@type": "Organization", name: NAME, url: base };
}

function breadcrumbs(base: string, locale: Locale, crumbs: Crumb[]): Node {
  return {
    "@type": "BreadcrumbList",
    itemListElement: crumbs.map((crumb, index) => ({
      "@type": "ListItem",
      position: index + 1,
      name: crumb.name,
      item: `${base}/${locale}${crumb.path}`,
    })),
  };
}

/** Service and breadcrumb of a city page (FE-08). `path` starts with "/"; no price, address, phone or hours. */
export function buildCityJsonLd({
  siteUrl,
  locale,
  path,
  name,
  city,
  crumbs,
}: {
  siteUrl: string;
  locale: Locale;
  path: string;
  name: string;
  city: string;
  crumbs: Crumb[];
}) {
  const base = trim(siteUrl);
  return pageGraph([
    {
      "@type": "Service",
      name,
      url: `${base}/${locale}${path}`,
      inLanguage: locale,
      provider: provider(base),
      areaServed: { "@type": "City", name: city },
    },
    breadcrumbs(base, locale, crumbs),
  ]);
}

/** Service (served in the given cities) and breadcrumb of an offer page (FE-08). */
export function buildOfferJsonLd({
  siteUrl,
  locale,
  path,
  name,
  description,
  cities,
  crumbs,
}: {
  siteUrl: string;
  locale: Locale;
  path: string;
  name: string;
  description: string;
  cities: string[];
  crumbs: Crumb[];
}) {
  const base = trim(siteUrl);
  return pageGraph([
    {
      "@type": "Service",
      name,
      description,
      url: `${base}/${locale}${path}`,
      inLanguage: locale,
      provider: provider(base),
      areaServed: cities.map((city) => ({ "@type": "City", name: city })),
    },
    breadcrumbs(base, locale, crumbs),
  ]);
}

/** JSON for an inline script: `<` is escaped so no value can end the tag. */
export function serializeJsonLd(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

import type { Locale } from "@fastgo/i18n";

/** Brand name is not a translated text. No address, phone, tax id, hours or prices: they wait on GOFAST. */
const NAME = "GOFAST";
const LOGO_PATH = "/brand/logo-light.png";

type Node = { "@type": "Organization" | "WebSite"; [key: string]: unknown };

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

/** JSON for an inline script: `<` is escaped so no value can end the tag. */
export function serializeJsonLd(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

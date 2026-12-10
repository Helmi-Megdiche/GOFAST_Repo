import { hasLocale } from "next-intl";
import { routing } from "@/i18n/routing";
import { buildManifest, manifestStrings } from "@/lib/pwa/manifest";

/** One manifest per language, built at build time (FE-13, GH-37). */
export const dynamicParams = false;

export function generateStaticParams() {
  return routing.locales.map((locale) => ({ locale }));
}

export async function GET(_request: Request, { params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) return new Response(null, { status: 404 });
  return new Response(JSON.stringify(buildManifest(locale, manifestStrings(locale))), {
    headers: { "Content-Type": "application/manifest+json" },
  });
}

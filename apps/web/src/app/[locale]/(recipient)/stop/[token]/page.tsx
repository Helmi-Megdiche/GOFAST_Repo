import type { Metadata } from "next";
import { hasLocale } from "next-intl";
import { getTranslations } from "next-intl/server";
import { StopOffers } from "@/components/offers/stop-offers";
import { routing } from "@/i18n/routing";
import { resolveLocale } from "@/lib/page";

type Props = { params: Promise<{ locale: string; token: string }> };

/** The token belongs to one person: no index, no referrer, nothing of it in the title (BO-18). */
export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) return {};
  const t = await getTranslations({ locale, namespace: "offerOptOut" });
  return {
    title: t("metaTitle"),
    robots: { index: false, follow: false },
    referrer: "no-referrer",
  };
}

/** BO-18 (YB1): the way out of a campaign message, without signing in. */
export default async function StopOffersPage({ params }: Props) {
  await resolveLocale(params);
  const { token } = await params;
  return <StopOffers token={token} />;
}

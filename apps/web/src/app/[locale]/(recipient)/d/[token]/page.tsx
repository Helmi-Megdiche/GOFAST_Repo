import type { Metadata } from "next";
import { hasLocale } from "next-intl";
import { getTranslations } from "next-intl/server";
import { RecipientLinkView } from "@/components/recipient/recipient-link-view";
import { routing } from "@/i18n/routing";
import { resolveLocale } from "@/lib/page";

type Props = { params: Promise<{ locale: string; token: string }> };

/** The token is a bearer secret: no index, no referrer, nothing of it in the title (SUI-02, R406). */
export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) return {};
  const t = await getTranslations({ locale, namespace: "recipientLink" });
  return {
    title: t("metaTitle"),
    robots: { index: false, follow: false },
    referrer: "no-referrer",
  };
}

/** SUI-02, D1: the recipient's personal link. The token is read from the path and used by the browser only. */
export default async function RecipientLinkPage({ params }: Props) {
  await resolveLocale(params);
  const { token } = await params;
  return <RecipientLinkView token={token} />;
}

import { hasLocale } from "next-intl";
import { getTranslations } from "next-intl/server";
import { PushScreen } from "@/components/account/push-screen";
import { routing } from "@/i18n/routing";
import { resolveLocale, type PageParams } from "@/lib/page";
import { pageMetadata } from "@/lib/seo";

export async function generateMetadata({ params }: PageParams) {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) return {};
  const t = await getTranslations({ locale, namespace: "push" });
  return pageMetadata({
    locale,
    path: "/compte/notifications",
    title: t("metaTitle"),
    noindex: true,
  });
}

/** IP02 (FE-13): notifications of this phone. The screen and its h1 are a client component. */
export default async function NotificationsPage({ params }: PageParams) {
  await resolveLocale(params);
  return <PushScreen />;
}

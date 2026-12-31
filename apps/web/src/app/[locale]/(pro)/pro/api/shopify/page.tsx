import { notFound } from "next/navigation";
import { useTranslations } from "next-intl";
import { RequireSession } from "@/components/account/require-session";
import { ShopifyConnect } from "@/components/pro/shopify-connect";
import { Link } from "@/i18n/navigation";
import { localizedMetadata, resolveLocale, type PageParams } from "@/lib/page";

export const generateMetadata = ({ params }: PageParams) =>
  localizedMetadata(params, "/pro/api/shopify", "proApiShopify", { noindex: true });

/** P08 (PRO-08): where to install the Shopify app and how to set it up. */
export default async function Page({ params }: PageParams) {
  await resolveLocale(params);
  // Inlined at build time, as the card of /pro/api reads it.
  const appUrl = process.env.NEXT_PUBLIC_SHOPIFY_APP_URL;
  if (!appUrl) notFound();
  return <Content appUrl={appUrl} />;
}

function Content({ appUrl }: { appUrl: string }) {
  const t = useTranslations("shopifyConnect");
  return (
    <>
      <div className="flex flex-col items-start gap-2">
        <Link href="/pro/api" className="text-sm font-semibold text-orange-dark underline">
          {t("back")}
        </Link>
        <h1 className="text-d2">{t("title")}</h1>
        <p className="text-muted">{t("intro")}</p>
      </div>
      <RequireSession kind="merchant">
        <ShopifyConnect appUrl={appUrl} />
      </RequireSession>
    </>
  );
}

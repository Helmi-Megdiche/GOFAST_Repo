import { useTranslations } from "next-intl";
import { RequireSession } from "@/components/account/require-session";
import { WooConnect } from "@/components/pro/woo-connect";
import { Link } from "@/i18n/navigation";
import { localizedMetadata, resolveLocale, type PageParams } from "@/lib/page";

export const generateMetadata = ({ params }: PageParams) =>
  localizedMetadata(params, "/pro/api/woocommerce", "proApiWooCommerce", { noindex: true });

/** P08 (PRO-08): download the WooCommerce extension and read how to install it. */
export default async function Page({ params }: PageParams) {
  await resolveLocale(params);
  return <Content />;
}

function Content() {
  const t = useTranslations("wooConnect");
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
        <WooConnect />
      </RequireSession>
    </>
  );
}

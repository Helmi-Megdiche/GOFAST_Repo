import { useTranslations } from "next-intl";
import { RequireSession } from "@/components/account/require-session";
import { ApiDocs } from "@/components/pro/api-docs";
import { Link } from "@/i18n/navigation";
import { localizedMetadata, resolveLocale, type PageParams } from "@/lib/page";
import { SITE_URL } from "@/lib/seo";

export const generateMetadata = ({ params }: PageParams) =>
  localizedMetadata(params, "/pro/api/documentation", "proApiDocs", { noindex: true });

/** P08 (PRO-07): the developer documentation of the partner API. */
export default async function Page({ params }: PageParams) {
  await resolveLocale(params);
  return <Content />;
}

function Content() {
  const t = useTranslations("apiDocs");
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
        <ApiDocs siteUrl={SITE_URL} />
      </RequireSession>
    </>
  );
}

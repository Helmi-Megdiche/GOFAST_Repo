import { useTranslations } from "next-intl";
import { RequireSession } from "@/components/account/require-session";
import { CompanyView } from "@/components/pro/company-view";
import { localizedMetadata, resolveLocale, type PageParams } from "@/lib/page";

export const generateMetadata = ({ params }: PageParams) =>
  localizedMetadata(params, "/pro/entreprise", "proCompany", { noindex: true });

/** PRO-01: the company account, read only. */
export default async function Page({ params }: PageParams) {
  await resolveLocale(params);
  return <Content />;
}

function Content() {
  const t = useTranslations("merchantCompany");
  return (
    <>
      <h1 className="text-d2">{t("title")}</h1>
      <RequireSession kind="merchant">
        <CompanyView />
      </RequireSession>
    </>
  );
}

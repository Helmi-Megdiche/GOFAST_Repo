import { useTranslations } from "next-intl";
import { RequireSession } from "@/components/account/require-session";
import { StatementsView } from "@/components/pro/statements-view";
import { localizedMetadata, resolveLocale, type PageParams } from "@/lib/page";

export const generateMetadata = ({ params }: PageParams) =>
  localizedMetadata(params, "/pro/releves", "proStatements", { noindex: true });

/** PRO-05: the outstanding balance and the monthly statements. */
export default async function Page({ params }: PageParams) {
  await resolveLocale(params);
  return <Content />;
}

function Content() {
  const t = useTranslations("merchantStatements");
  return (
    <>
      <h1 className="text-d2">{t("title")}</h1>
      <RequireSession kind="merchant">
        <StatementsView />
      </RequireSession>
    </>
  );
}

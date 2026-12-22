import { useTranslations } from "next-intl";
import { RequireSession } from "@/components/account/require-session";
import { CodView } from "@/components/pro/cod-view";
import { localizedMetadata, resolveLocale, type PageParams } from "@/lib/page";

export const generateMetadata = ({ params }: PageParams) =>
  localizedMetadata(params, "/pro/cod", "proCod", { noindex: true });

/** P04 (PRO-04): the cash on delivery of the company. */
export default async function Page({ params }: PageParams) {
  await resolveLocale(params);
  return <Content />;
}

function Content() {
  const t = useTranslations("merchantCod");
  return (
    <>
      <div className="flex flex-col gap-1">
        <h1 className="text-d2">{t("title")}</h1>
        <p className="text-muted">{t("subtitle")}</p>
      </div>
      <RequireSession kind="merchant">
        <CodView />
      </RequireSession>
    </>
  );
}

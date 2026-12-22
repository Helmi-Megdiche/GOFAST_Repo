import { useTranslations } from "next-intl";
import { RequireSession } from "@/components/account/require-session";
import { LabelsView } from "@/components/pro/labels-view";
import { localizedMetadata, resolveLocale, type PageParams } from "@/lib/page";

export const generateMetadata = ({ params }: PageParams) =>
  localizedMetadata(params, "/pro/etiquettes", "proLabels", { noindex: true });

/** P09 (MER8, PRO-06): the parcel labels of the orders not picked up yet. */
export default async function Page({ params }: PageParams) {
  await resolveLocale(params);
  return <Content />;
}

function Content() {
  const t = useTranslations("parcelLabels");
  return (
    <>
      <h1 id="labels-title" tabIndex={-1} className="text-d2 outline-none">
        {t("title")}
      </h1>
      <RequireSession kind="merchant">
        <LabelsView />
      </RequireSession>
    </>
  );
}

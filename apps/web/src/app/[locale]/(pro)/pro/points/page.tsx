import { useTranslations } from "next-intl";
import { RequireSession } from "@/components/account/require-session";
import { PickupPointsView } from "@/components/pro/pickup-points-view";
import { localizedMetadata, resolveLocale, type PageParams } from "@/lib/page";

export const generateMetadata = ({ params }: PageParams) =>
  localizedMetadata(params, "/pro/points", "proPoints", { noindex: true });

/** P06 (MER6, PRO-03): the pickup points of the company. */
export default async function Page({ params }: PageParams) {
  await resolveLocale(params);
  return <Content />;
}

function Content() {
  const t = useTranslations("pickupPoints");
  return (
    <>
      <h1 id="pickup-points-title" tabIndex={-1} className="text-d2 outline-none">
        {t("title")}
      </h1>
      <RequireSession kind="merchant">
        <PickupPointsView />
      </RequireSession>
    </>
  );
}

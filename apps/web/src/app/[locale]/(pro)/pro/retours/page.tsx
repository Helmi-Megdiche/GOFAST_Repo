import { Suspense } from "react";
import { useTranslations } from "next-intl";
import { RequireSession } from "@/components/account/require-session";
import { ReturnsView } from "@/components/pro/returns-view";
import { localizedMetadata, resolveLocale, type PageParams } from "@/lib/page";

export const generateMetadata = ({ params }: PageParams) =>
  localizedMetadata(params, "/pro/retours", "proReturns", { noindex: true });

/** PRO-09: the company's returns by reason, city and product. Every team member (no amount, H5). */
export default async function Page({ params }: PageParams) {
  await resolveLocale(params);
  return <Content />;
}

function Content() {
  const t = useTranslations("merchantReturns");
  return (
    <>
      <h1 className="text-d2">{t("title")}</h1>
      <RequireSession kind="merchant">
        <Suspense>
          <ReturnsView />
        </Suspense>
      </RequireSession>
    </>
  );
}

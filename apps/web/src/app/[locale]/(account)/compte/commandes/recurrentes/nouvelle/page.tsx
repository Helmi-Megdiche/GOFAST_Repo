import { Suspense } from "react";
import { useTranslations } from "next-intl";
import { RequireSession } from "@/components/account/require-session";
import { RecurringNew } from "@/components/recurring/recurring-new";
import { localizedMetadata, resolveLocale, type PageParams } from "@/lib/page";

export const generateMetadata = ({ params }: PageParams) =>
  localizedMetadata(params, "/compte/commandes/recurrentes/nouvelle", "recurringNew", {
    noindex: true,
  });

/** CMD-11: recurring orders. The query is read on the client, inside Suspense. */
export default async function NewRecurringPage({ params }: PageParams) {
  await resolveLocale(params);
  return <Content />;
}

function Content() {
  const t = useTranslations("recurring.new");
  return (
    <>
      <h1 className="text-d2">{t("title")}</h1>
      <RequireSession kind="customer">
        <Suspense>
          <RecurringNew space="customer" />
        </Suspense>
      </RequireSession>
    </>
  );
}

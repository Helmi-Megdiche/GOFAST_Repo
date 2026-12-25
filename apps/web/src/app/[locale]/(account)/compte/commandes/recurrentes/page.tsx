import { Suspense } from "react";
import { useTranslations } from "next-intl";
import { RequireSession } from "@/components/account/require-session";
import { RecurringList } from "@/components/recurring/recurring-list";
import { localizedMetadata, resolveLocale, type PageParams } from "@/lib/page";

export const generateMetadata = ({ params }: PageParams) =>
  localizedMetadata(params, "/compte/commandes/recurrentes", "recurringOrders", { noindex: true });

/** CMD-11: recurring orders. The query is read on the client, inside Suspense. */
export default async function RecurringPage({ params }: PageParams) {
  await resolveLocale(params);
  return <Content />;
}

function Content() {
  const t = useTranslations("recurring.list");
  return (
    <>
      <h1 className="text-d2">{t("title")}</h1>
      <RequireSession kind="customer">
        <Suspense>
          <RecurringList space="customer" />
        </Suspense>
      </RequireSession>
    </>
  );
}

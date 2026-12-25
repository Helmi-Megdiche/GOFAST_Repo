import { useTranslations } from "next-intl";
import { FeatureGate } from "@/components/account/feature-gate";
import { RequireSession } from "@/components/account/require-session";
import { CompanyInvoices } from "@/components/pro/invoices-view";
import { localizedMetadata, resolveLocale, type PageParams } from "@/lib/page";

export const generateMetadata = ({ params }: PageParams) =>
  localizedMetadata(params, "/pro/factures", "proInvoices", { noindex: true });

/** ESP-05, EX09: the company's invoices and credit notes, for its admin (H5). */
export default async function Page({ params }: PageParams) {
  await resolveLocale(params);
  return <Content />;
}

function Content() {
  const t = useTranslations("invoices.list");
  return (
    <>
      <h1 className="text-d2">{t("title")}</h1>
      <RequireSession kind="merchant">
        <FeatureGate feature="invoices">
          <CompanyInvoices />
        </FeatureGate>
      </RequireSession>
    </>
  );
}

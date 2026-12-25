import { useTranslations } from "next-intl";
import { FeatureGate } from "@/components/account/feature-gate";
import { RequireSession } from "@/components/account/require-session";
import { CompanyInvoiceDetail } from "@/components/pro/invoices-view";
import { localizedMetadata, resolveLocale } from "@/lib/page";

type Props = { params: Promise<{ locale: string; number: string }> };

export const generateMetadata = async ({ params }: Props) => {
  const { locale } = await params;
  return localizedMetadata(Promise.resolve({ locale }), "/pro/factures", "proInvoice", {
    noindex: true,
  });
};

/** ESP-05, EX09: C05 on one of the company's invoices or credit notes. */
export default async function Page({ params }: Props) {
  const { locale, number } = await params;
  await resolveLocale(Promise.resolve({ locale }));
  return <Content number={number} />;
}

function Content({ number }: { number: string }) {
  const t = useTranslations("invoices.detail");
  return (
    <>
      <h1 className="text-d2">{t("title")}</h1>
      <RequireSession kind="merchant">
        <FeatureGate feature="invoices">
          <CompanyInvoiceDetail number={decodeURIComponent(number)} />
        </FeatureGate>
      </RequireSession>
    </>
  );
}

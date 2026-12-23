import { useTranslations } from "next-intl";
import { OrderDetailView } from "@/components/account/order-detail";
import { RequireSession } from "@/components/account/require-session";
import { localizedMetadata, resolveLocale } from "@/lib/page";

type Props = { params: Promise<{ locale: string; code: string }> };

export const generateMetadata = async ({ params }: Props) => {
  const { locale } = await params;
  return localizedMetadata(Promise.resolve({ locale }), "/pro/commandes", "proOrder", {
    noindex: true,
  });
};

/** ESP-04, SUI-05, CMD-08 for a merchant: C03 on the company's order. */
export default async function Page({ params }: Props) {
  const { locale, code } = await params;
  await resolveLocale(Promise.resolve({ locale }));
  return <Content code={code} />;
}

function Content({ code }: { code: string }) {
  const t = useTranslations("merchantOrders");
  return (
    <>
      <h1 className="text-d2">{t("detailTitle")}</h1>
      <RequireSession kind="merchant">
        <OrderDetailView code={decodeURIComponent(code)} space="merchant" />
      </RequireSession>
    </>
  );
}

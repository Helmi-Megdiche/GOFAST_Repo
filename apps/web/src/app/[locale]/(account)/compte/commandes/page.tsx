import { Suspense } from "react";
import { useTranslations } from "next-intl";
import { Button, Icon } from "@fastgo/ui";
import { OrdersList } from "@/components/account/orders-list";
import { RequireSession } from "@/components/account/require-session";
import { Link } from "@/i18n/navigation";
import { localizedMetadata, resolveLocale, type PageParams } from "@/lib/page";

export const generateMetadata = ({ params }: PageParams) =>
  localizedMetadata(params, "/compte/commandes", "accountOrders", { noindex: true });

/** C02 (ESP-04): the filters are read from the URL on the client, inside Suspense. */
export default async function OrdersPage({ params }: PageParams) {
  await resolveLocale(params);
  return <Orders />;
}

function Orders() {
  const t = useTranslations("orders.list");
  const r = useTranslations("recurring");
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-d2">{t("title")}</h1>
        <Button as={Link} href="/compte/commandes/recurrentes" variant="secondary">
          <Icon name="cal" />
          {r("listLink")}
        </Button>
      </div>
      <RequireSession kind="customer">
        <Suspense>
          <OrdersList space="customer" />
        </Suspense>
      </RequireSession>
    </>
  );
}

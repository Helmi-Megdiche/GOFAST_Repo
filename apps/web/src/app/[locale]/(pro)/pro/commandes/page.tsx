import { Suspense } from "react";
import { useTranslations } from "next-intl";
import { Button, Icon } from "@fastgo/ui";
import { OrdersList } from "@/components/account/orders-list";
import { RequireSession } from "@/components/account/require-session";
import { Link } from "@/i18n/navigation";
import { localizedMetadata, resolveLocale, type PageParams } from "@/lib/page";

export const generateMetadata = ({ params }: PageParams) =>
  localizedMetadata(params, "/pro/commandes", "proOrders", { noindex: true });

/** RC1 (ESP-04, PRO-01): the company's orders, on the client space's list. */
export default async function Page({ params }: PageParams) {
  await resolveLocale(params);
  return <Content />;
}

function Content() {
  const t = useTranslations("merchantOrders");
  const r = useTranslations("recurring");
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-d2">{t("title")}</h1>
        <div className="flex flex-wrap gap-3 max-sm:w-full">
          <Button
            as={Link}
            href="/pro/commandes/recurrentes"
            variant="secondary"
            className="max-sm:w-full"
          >
            <Icon name="cal" />
            {r("listLink")}
          </Button>
          <Button as={Link} href="/pro/import" variant="secondary" className="max-sm:flex-1">
            <Icon name="file" />
            {t("import")}
          </Button>
          <Button as={Link} href="/commander" className="max-sm:flex-1">
            <Icon name="plus" />
            {t("newOrder")}
          </Button>
        </div>
      </div>
      <RequireSession kind="merchant">
        <Suspense>
          <OrdersList space="merchant" />
        </Suspense>
      </RequireSession>
    </>
  );
}

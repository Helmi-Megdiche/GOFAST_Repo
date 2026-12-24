import { useTranslations } from "next-intl";
import { Button, Card } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";

/** P08 "Connecter votre boutique" (PRO-08). WooCommerce only: the Shopify app is not built. */
export function ShopConnectCards() {
  const t = useTranslations("wooConnect.card");
  return (
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      <Card as="section" aria-labelledby="woo-card" className="flex flex-col gap-2">
        <h2 id="woo-card" className="text-h4">
          {t("title")}
        </h2>
        <p className="text-sm text-muted">{t("text")}</p>
        <Button as={Link} href="/pro/api/woocommerce" variant="secondary" className="mt-auto">
          {t("action")}
        </Button>
      </Card>
    </div>
  );
}

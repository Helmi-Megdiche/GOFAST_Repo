import { useTranslations } from "next-intl";
import { Button, Card } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";

/**
 * P08 "Connecter votre boutique" (PRO-08). Shopify only once its app is in Shopify's store:
 * NEXT_PUBLIC_SHOPIFY_APP_URL is its address there.
 */
export function ShopConnectCards() {
  const woo = useTranslations("wooConnect.card");
  const shopify = useTranslations("shopifyConnect.card");
  const shops = [
    { id: "woo", t: woo, href: "/pro/api/woocommerce" },
    ...(process.env.NEXT_PUBLIC_SHOPIFY_APP_URL
      ? [{ id: "shopify", t: shopify, href: "/pro/api/shopify" }]
      : []),
  ];
  return (
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {shops.map(({ id, t, href }) => (
        <Card key={id} as="section" aria-labelledby={`${id}-card`} className="flex flex-col gap-2">
          <h2 id={`${id}-card`} className="text-h4">
            {t("title")}
          </h2>
          <p className="text-sm text-muted">{t("text")}</p>
          <Button as={Link} href={href} variant="secondary" className="mt-auto">
            {t("action")}
          </Button>
        </Card>
      ))}
    </div>
  );
}

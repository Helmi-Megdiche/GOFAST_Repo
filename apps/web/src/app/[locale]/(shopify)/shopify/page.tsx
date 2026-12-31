import { notFound } from "next/navigation";
import { NextIntlClientProvider } from "next-intl";
import { getMessages } from "next-intl/server";
import { ShopifyApp } from "@/components/shopify/shopify-app";
import { localizedMetadata, resolveLocale, type PageParams } from "@/lib/page";

export const generateMetadata = ({ params }: PageParams) =>
  localizedMetadata(params, "/shopify", "shopify", { noindex: true });

export const dynamic = "force-dynamic";

/**
 * PRO-08: the app inside the Shopify admin, with no header nor footer of the site. Not there without
 * SHOPIFY_CLIENT_ID. Its texts are its own: the other pages do not carry them.
 */
export default async function Page({ params }: PageParams) {
  await resolveLocale(params);
  if (!process.env.SHOPIFY_CLIENT_ID) notFound();
  const { common, placeholders, order, shopifyApp } = await getMessages();
  return (
    <NextIntlClientProvider messages={{ common, placeholders, order, shopifyApp }}>
      <ShopifyApp />
    </NextIntlClientProvider>
  );
}

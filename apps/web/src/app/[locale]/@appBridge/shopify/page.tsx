/**
 * PRO-08: App Bridge, in the <head> of the Shopify page before any other script, as Shopify asks. A
 * plain tag in the HTML the server sends: with `async`, `defer` or next/script it does not start.
 */
export const dynamic = "force-dynamic";

export default function Page() {
  // Read at run time: one image serves every environment.
  const clientId = process.env.SHOPIFY_CLIENT_ID;
  if (!clientId) return null;
  return (
    <>
      <meta name="shopify-api-key" content={clientId} />
      {/* eslint-disable-next-line @next/next/no-sync-scripts -- App Bridge must block parsing */}
      <script src="https://cdn.shopify.com/shopifycloud/app-bridge.js" />
    </>
  );
}

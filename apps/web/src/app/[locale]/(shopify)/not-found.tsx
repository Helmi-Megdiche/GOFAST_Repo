import { SiteFooter } from "@/components/site-footer";
import { SiteHeader } from "@/components/site-header";
import NotFound from "../(site)/not-found";

/** PRO-08 while Shopify is off: the site's own page, with the header and footer this group does not have. */
export default function ShopifyNotFound() {
  return (
    <div className="flex min-h-dvh flex-col">
      <SiteHeader />
      <main id="main" className="flex-1">
        <NotFound />
      </main>
      <SiteFooter />
    </div>
  );
}

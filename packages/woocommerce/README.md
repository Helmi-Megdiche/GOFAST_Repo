# GOFAST for WooCommerce (PRO-08)

`plugin/` is the WordPress plugin. `src/zip.ts` packs it for `GET /downloads/gofast-woocommerce.zip`: it writes the address of the site in the
main file and the French and Arabic texts from `packages/i18n` (`woocommercePlugin`, keyed by the English text in the PHP).

How it works:

- An order that becomes "Processing" is put in WooCommerce's background queue and sent to `POST /v1/partner/orders`. The body and its
  Idempotency-Key are saved on the order before the call and sent again unchanged until there is a clear answer, for 20 hours at most (GOFAST
  keeps a key 24 hours). After that a person checks before it is sent anew.
- Connecting with a key adds the shop's address to the company's webhooks. `POST /wp-json/gofast/v1/events` checks the signature and the age, then
  takes the status under a lock of the order; an older status never replaces a newer one.
- "Delivered" completes the order. Partially delivered, returned, lost and canceled put it on hold. An order the merchant closed is not touched.

Checks:

| Command | What it does |
|---|---|
| `composer install && vendor/bin/phpcs` (here) | WordPress coding and security standard |
| `pnpm --filter @fastgo/woocommerce test` | The zip, and that every text of the PHP has its translations |
| `pnpm --filter @fastgo/api test:shop` | Needs Docker. WordPress, WooCommerce and the plugin against the real API, its worker and database |

To try an older shop: `SHOP_WORDPRESS=<image> SHOP_WOO=<version> SHOP_WOO_SHA256=<hash>` before `test:shop`.

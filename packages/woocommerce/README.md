# GOFAST for WooCommerce (PRO-08)

`plugin/` is the WordPress plugin. `src/zip.ts` packs it for `GET /downloads/apex-delivery-woocommerce.zip`: it writes the address of the site in the
main file and the French and Arabic texts from `packages/i18n` (`woocommercePlugin`, keyed by the English text in the PHP).

How it works:

- An order that becomes "Processing" is put in WooCommerce's background queue and sent to `POST /v1/partner/orders`. The body and its
  Idempotency-Key are saved on the order before the call and sent again unchanged until there is a clear answer, for 20 hours at most (GOFAST
  keeps a key 24 hours). After that, or with another API key, a person checks before it is sent anew.
- The order number WooCommerce shows goes with it as `reference`. The `tracking_url` GOFAST gives (the public tracking page, none for a test
  order) is linked from the order and the list.
- A price asked after weighing (R208) is read at GOFAST when `order.weight_price_changed` arrives. The merchant answers from the order actions,
  with the total they saw; the WooCommerce status does not move.
- What changed on the order while it was on its way (amount, address, canceled) is written in a note: GOFAST has no route to change an order. An
  order canceled at GOFAST can be sent again.
- Every hour, an order left waiting with no try planned goes back in the queue. After 20 hours the merchant is told instead.
- Connecting with a key adds the shop's address to the company's webhooks. `POST /wp-json/gofast/v1/events` checks the signature and the age, takes each `webhook-id` once in 10 minutes, then
  takes the status under a lock of the order; an event that looks older than what is known makes the shop read the status again (a proof made with no network comes late).
- A copy of the shop at another address (staging) is not connected, so it orders nothing. After a move, paste the key again.
- To get a new signing secret: disconnect, then connect.
- "Delivered" completes the order. Partially delivered, returned, lost and canceled put it on hold. An order the merchant closed is not touched.

Checks:

| Command | What it does |
|---|---|
| `composer install && vendor/bin/phpcs` (here) | WordPress coding and security standard |
| `pnpm --filter @fastgo/woocommerce test` | The zip, and that every text of the PHP has its translations |
| `pnpm --filter @fastgo/api test:shop` | Needs Docker. WordPress, WooCommerce and the plugin against the real API, its worker and database |

To try an older shop: `SHOP_WORDPRESS=<image> SHOP_WOO=<version> SHOP_WOO_SHA256=<hash>` before `test:shop`.

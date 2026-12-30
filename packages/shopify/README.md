# Shopify app (PRO-08)

`shopify.app.toml` is the app's settings at Shopify. The code is in `apps/api` (`/v1/shopify/*`, worker) and `apps/web` (`/{locale}/shopify`). Shopify changes its screens often: if a name below is not there, look at https://shopify.dev/docs/apps.

## Create the app (once)

1. In the Dev Dashboard, create an app. **Do not choose a distribution.** That choice is final. Choosing the App Store is what costs the 19 USD registration, and it can wait until the app has been tried.
2. Copy the client ID into `client_id` in the toml, replace `[DOMAINE]` everywhere with the site's domain, then run `shopify app deploy` from this folder. Neither value is a secret.

## The key pair (on your machine, outside the repo)

The server proves who it is with this key. Never paste, print or commit `private.pem`.

```sh
umask 077 && mkdir -p ~/shopify-key && cd ~/shopify-key
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out private.pem
openssl pkey -in private.pem -pubout -out public.pem
node -p 'JSON.stringify({...require("crypto").createPublicKey(require("fs").readFileSync("public.pem")).export({format:"jwk"}), kid:"apex-1", alg:"RS256", use:"sig"})'
```

The last command prints the public key only. Paste it in the app's Settings > Credentials > Public keys > Add key.

## The four server variables

In the server's env file, all four or none (the api refuses a partial set):

```sh
SHOPIFY_CLIENT_ID=   # Settings > Credentials
SHOPIFY_CLIENT_SECRET=   # Settings > Credentials
SHOPIFY_KEY_ID=apex-1   # the kid above
```

Add the private key in base64 on one line without showing it:

```sh
printf 'SHOPIFY_PRIVATE_KEY=%s\n' "$(base64 -w0 ~/shopify-key/private.pem)" >> <server env file>
```

The website needs `SHOPIFY_CLIENT_ID` too (compose passes it). `SHOPIFY_APP_URL` (repo variable, built into the web image) stays empty until the app is in the App Store; it shows the Shopify card on `/pro/api`.

## At Shopify

- **Protected customer data** (Settings > Access requests): customer data, and the fields **name, address and phone**. Reason: "to deliver the order: the driver needs who receives it, where, and a number to call". **No e-mail.** On a development store this works once saved; a public app is reviewed before real shops.
- **IP allowlist** (Settings, network policies): the server's public IP address.

## Try it on a development store

The staging password stays: Shopify cannot pass it (neither the frame nor its webhooks), so the app cannot be tried against staging as it is closed. Use an environment without that password, with test data only.

Install the app on the store from the Dev Dashboard, then check:

1. It opens inside the Shopify admin, in the admin's language (try Arabic).
2. A test key connects; a wrong one is refused. Save the settings.
3. An order with cash on delivery appears, is sent, and shows its tracking number. Check the exact name Shopify gives cash on delivery.
4. An order paid online leaves only once paid.
5. A bad phone number shows the reason; correct it, send again.
6. Cancel an order in Shopify after it was sent: the page warns.
7. The fulfillment and its statuses appear on the order in Shopify.
8. Uninstall the app: nothing more is sent.

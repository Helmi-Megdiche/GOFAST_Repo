# apps/web

Public site, order flow, auth, client space, merchant space, recipient link. Owner: Engineer 1.
Read the root `CLAUDE.md` first. This file only covers what is specific to this app.

## Stack

Next.js 16 (App Router, Turbopack), React 19, Tailwind CSS v4, next-intl 4, TypeScript strict.
Playwright + axe-core for end-to-end checks. Everything runs on mock data for now.

## Folder layout

```
apps/web/
├─ public/brand/            logo-dark.svg (navy backgrounds), logo-light.svg (light backgrounds), TEMP app icons (icon-192, icon-512, icon-maskable-512, apple-touch-icon)
├─ public/sw.js             web push worker (IP02): push and notificationclick only, no fetch handler, no cache
├─ public/examples/         bon-de-commande-exemple.pdf (W16 sample slip, marked EXEMPLE, fake data)
├─ e2e/                     Playwright tests (ui, routing, public-site, order-flow, auth) + helpers.ts
├─ playwright.config.ts     builds and serves the app on :3100 with FG_DEV_UI=1
└─ src/
   ├─ proxy.ts              next-intl routing ("/" -> cookie language or /fr). Next 16 name for middleware.
   ├─ global.d.ts           typed message keys and Locale for next-intl
   ├─ i18n/
   │  ├─ routing.ts         locales fr, ar, en; prefix always; detection off
   │  ├─ request.ts         loads the catalogs from @fastgo/i18n, sets the Africa/Tunis time zone
   │  └─ navigation.ts      Link, usePathname, useRouter, redirect: use these, not next/link
   ├─ app/
   │  ├─ fonts.ts           next/font: Poppins, Inter, JetBrains Mono, Noto Sans Arabic
   │  ├─ font-files/        the small Arabic file of the language switcher, its licence, how to cut it again
   │  ├─ globals.css        Tailwind + @fastgo/ui theme, scans packages/ui for classes
   │  └─ [locale]/
   │     ├─ layout.tsx      <html lang dir> (the only place), fonts, intl provider, skip link. No chrome.
   │     ├─ (site)/         route group (not in the URL): layout.tsx = header, <main id="main">, footer
   │     │  ├─ page.tsx (home), not-found.tsx, [...rest]/page.tsx (unknown path -> localized 404)
   │     │  ├─ services, commercants, suivi, zones, aide, contact, livreur, installer (IP01), legal/[doc]   public site (French slugs in every language)
   │     │  ├─ connexion, inscription, code, mot-de-passe(/nouveau), google-telephone   W18 to W22, noindex
   │     │  ├─ rejoindre       SEC2: an invited person joins a company (phone, code, password), noindex
   │     │     │  └─ dev/ui/page.tsx  component showcase (see below)
   │     ├─ manifest.webmanifest/route.ts   web app manifest of the language (FE-13), static per locale
   │     ├─ (account)/      client space chrome (header, SpaceNav, sign-out, footer): compte (C01), compte/commandes (C02), compte/commandes/[code] (C03), compte/factures(/[number]) (C04, C05), compte/reclamations (C06), reclamations/nouvelle and reclamations/[ref] (C07), compte/adresses (C08), compte/profil (C09), compte/email (ESP-01), compte/notifications (IP02), noindex
   │     ├─ (pro)/          merchant space chrome, same parts: pro (P01), pro/commandes(/[code]) (C02 and C03 for a company), pro/factures(/[number]) (C04, C05 for a company admin), pro/reclamations, reclamations/nouvelle and reclamations/[ref] (C06, C07 for a company), pro/import (P02, P03), pro/cod and pro/cod/[id] (P04, P05), pro/releves (PRO-05), pro/retours (PRO-09: returns by reason, city and product, every member), pro/points (P06), pro/equipe (P07), pro/entreprise (PRO-01, read only), pro/etiquettes (P09), noindex
   │     ├─ (shopify)/      no chrome: shopify (PRO-08, the app inside the Shopify admin, noindex, 404 without SHOPIFY_CLIENT_ID). Its headers come from proxy.ts (framed by the shop's admin, App Bridge allowed), its App Bridge tag from the slot [locale]/@appBridge. pro/api/shopify: steps, 404 without NEXT_PUBLIC_SHOPIFY_APP_URL
   │     └─ (cmd)/          order chrome: logo, language, "Enregistrer et quitter", no nav or footer
   │        └─ commander/   entry (first incomplete step), expediteur, destinataire, colis, service,
   │                        verification, code, confirmation, hors-zone (W11 to W17), all noindex
   ├─ components/           app-level components (site-header/footer, mobile-menu, money, page-hero...)
   │  ├─ home/, tracking/, zones/, help/, contact/, driver/   one folder per page that has client forms
   │  ├─ install/           numbered install steps of /installer
   │  ├─ account/           C01 to C09 views (orders, invoices, claims, address book, profile, close-account dialog, e-mail screen), use-loader (loading/error/retry), order status badge, guard, nav
   │  ├─ order/             cmd header, cancel-placed-order (CMD-08, on C03 and W16), step frame, one component per step, price aside, address field
   │  ├─ auth/              W18 to W22 forms, the shared code step (W20), mock Google chooser
   │  └─ dev/ui-showcase.tsx
   └─ lib/
      ├─ data/              mock data layer. Pages read from here; swapped for the API client later.
      │  └─ fixtures/       example data (names, amounts, tracking codes). Never in components.
      ├─ forms/             zod schemas (error codes, not text) and useErrorMessage
      ├─ order/             draft (the one localStorage module), clock, example-data, schemas, steps (guard),
      │                     request, submit (idempotency). Unsourced values: packages/domain/src/order/constants.ts
      ├─ auth/              route guard, in-memory auth flow (safeNext is in packages/domain)
      ├─ pwa/               manifest builder (pure), standalone detection (installed app or not), web push (push.ts)
      ├─ seo.ts, page.ts    title/description/canonical/hreflang helper, locale + metadata helpers
      ├─ storage.ts         safe localStorage access (missing, full or broken storage never breaks a page)
      └─ the pure rules (phone, digits, tracking code, limits, constants, pricing, slots, proof, split,
         weight, money input, safeNext, attachments) are in `packages/domain`: import them from
         `@fastgo/domain`. `order/example-data.ts` binds pricing and slots to the example fixtures.
```

## Mock data rules

- Functions in `lib/data` return codes, keys, ISO UTC dates and millimes. **Never display text.** Words come from the catalogs.
- Values GOFAST has not given yet (prices, hours, limits, fees, cities) are `null`: the page prints the
  placeholder in the active language (`placeholders.*`: `[PRIX]`, `[HEURE]`, `[LIMITE]`, `[TARIF]`, `[VILLE]`...).
- `NEXT_PUBLIC_SITE_URL` (see `.env.example`) feeds the canonical and hreflang links, the sitemap and the JSON-LD.
- SEO (FE-08): `lib/seo-routes.ts` is the list of public pages (sitemap, `legal/[doc]`) and of private prefixes (robots). `app/sitemap.ts` and `app/robots.ts` are metadata routes; `proxy.ts` skips them (paths with a dot). Home carries one JSON-LD block (`lib/json-ld.ts`: Organization and WebSite, name, url, logo, language only; no address, phone, tax id, hours or prices until GOFAST gives them). The CSP has `'unsafe-inline'` for scripts, so the block needs no nonce. A new indexable page goes in `INDEXABLE_PATHS`.
- Indexing is off by default: `robots.txt` says `Disallow: /` unless the runtime variable `FG_INDEXING=on` is set on the web container AND `NEXT_PUBLIC_SITE_URL` is a real address (not localhost, not `.invalid`). Runtime, not `NEXT_PUBLIC_`, because one image serves staging and production. Production must set it. `NEXT_PUBLIC_SITE_URL` itself is fixed at build time: staging's sitemap and canonical links carry the URL of the image's build. Private prefixes are disallowed, so a linked private URL can still be indexed by address only (crawlers never read its noindex).
- `pnpm --filter @fastgo/web test` runs the unit tests of the data layer and the form schemas.

## Order flow and sign-in (Prompt 3)

- The mock "server" keeps its tables in localStorage on this device (`lib/data/mock-db.ts`):
  `fg.mock.accounts`, `fg.mock.codes` (no code is stored: the n-th code sent is a fixture),
  `fg.mock.orders`, `fg.mock.idempotency`, and since ESP-00 the order model: `fg.mock.accountOrders`,
  `parcels`, `missions`, `statusEvents`, `deliveryCodes`, `recipientLinks`, `outbox`, since ESP-02 `addresses` and `recipients` (the address book, scoped by `accountId`), since ESP-05/06 `invoices`, `invoiceLines`, `creditNotes` (readers only: no writer of an issued invoice, R602), `tickets`, `ticketMessages`, `ticketKeys` (seed `fg.mock.seed.billing`), since MER6 `team` and `pickupPoints` (saved rows over the account holder and the fixtures; a removed member or an archived point is kept), since PRO-07 `apiKeys` and `webhooks` (never a key or a signing secret), plus `fg.mock.seed`, and since FE-12 `headOffice` (read only, absent by default)
  ("orders-v1": the fixture orders are built once through `transition`) and `fg.mock.failNext:<op>`.
  The session is `fg.mock.session` (account id, user id, role, kind, contract,
  verified flag, masked phone only); sign-out never touches the `fg.mock.*` tables. The draft is `fg.order.draft.v1`. Nothing else.
- Fixture values, mock only, never in the UI (`lib/data/fixtures/accounts.ts`): password
  `fastgo-demo-2026`; customer `+216 98 000 001`; merchants `+216 71 000 001` (contract validated)
  and `+216 71 000 002` (pending); SMS / e-mail codes `482615`, then `731904`, then `590286`;
  Google chooser: Amel B. (new e-mail) and Sami T. (known e-mail). Team members of the validated
  merchant (same password): Yasmine K. `+216 71 000 011` (admin) and Walid H. `+216 71 000 012`
  (user); both land on `/pro`. Other fake customers: Lina M. (no orders), Karim S., Hana R.
- Accounts (ESP-02, R105, R902): a row has `locale` (saved from C09 or the site switcher when signed in, applied at
  sign-in), `status` and `closedAt`, and `notifications`. Closing (`lib/data/close-account.ts`, individuals only)
  keeps the row and the id, erases name, phone, e-mail and Google link, turns the owner's sender copies into
  `CLOSED_ACCOUNT_NAME` (a catalog key) and empties the owner's outbox `params` name and phone, in one write
  (`writeManyJson`). No business record is deleted. A new sign-up with the same phone is a new account.
- `localStorage["fg.mock.failNextOrderResponse"] = "true"` makes the next order answer get lost
  after the order was created, and `fg.mock.failNextOrderRequest` loses the next request before
  any order exists (tests of the network cut, R202).
- Zones (`lib/data/zones.ts`): Avenue Habib Bourguiba, Rue Ibn Khaldoun and an in-zone pin offer
  Express, Standard and Programmée (W14); Rue de Marseille offers Express and Standard only (W05's
  answer, and the disabled Programmée card); Route de Sousse is out of zone.
- Unsourced values (code length, validity, resend delay, attempts, password length, draft
  retention) live in `packages/domain/src/order/constants.ts` only. Prices are example fixtures
  (`lib/data/fixtures/pricing.ts`), labelled "Montants d'exemple".
- Steps read the draft in the browser: each page server-renders its h1 and a busy placeholder, and
  `<noscript>` says ordering needs JavaScript.

## Languages

- Routes are `/fr`, `/ar`, `/en`. French is the default. `/` goes to the language the visitor chose
  last (cookie `NEXT_LOCALE`), otherwise `/fr`. The browser's Accept-Language header is ignored.
- `src/app/[locale]/layout.tsx` is the only place that sets `lang` and `dir`.
- Strings: `useTranslations()` / `getTranslations()`. Keys live in `packages/i18n/src/messages/{fr,en,ar}.json`,
  added in all three files in the same commit. Then run `pnpm --filter @fastgo/i18n ar-review`
  (the unit test fails if `AR-REVIEW.md` is out of date).
- Mockup translations are a reference only (`docs/ui/i18n/mockup-*.json`, keyed by the French text).
  Import strings page by page, with semantic keys.
- Server pages and route-group layouts call `resolveLocale(params)` (`lib/page.ts`) first, to stay
  statically renderable. A layout that skips it makes every page below it render on demand.
- Amounts and dates: `<Money millimes={...} />` and `<DateTime value={...} />` from `components/money.tsx`.
  They format with the shared helpers and wrap the result in `dir="ltr"`. Phone numbers and
  tracking codes: wrap in `<Ltr>` from `@fastgo/ui`.

## Security headers (GH-162)

- `next.config.ts` `headers()` sets on every page (not `/v1`, `/_next`, files with an extension): `Content-Security-Policy`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `X-Frame-Options: DENY`. The CSP is enforced (#438): it stops outside scripts, connections, frames, plugins, `eval`, forms posting elsewhere and being framed. `'unsafe-inline'` in `script-src` is kept, provisional (24 Dec 2026): an inline script injected into a page still runs. Closing that needs a nonce through `proxy.ts`, as the back office does (#583); here it would make every public page dynamic.
- Audience measurement (FE-09) needs no new origin: Matomo is served from this origin under `/stats/`, so the policy string is unchanged.
- `e2e/size-budget.spec.ts` gives each of six pages a limit in KB, requests and layout shift for a first visit on a phone, and checks that no font file is loaded for nothing. When it fails, find what was added; raise a number only with the reason in the PR.
- `e2e/security-headers.spec.ts` checks the exact policy string and that public pages, the order flow and the account pages log no violation (`watchCspViolations` in `e2e/helpers.ts`). A change to the policy changes that string too. A new external origin (map tiles, analytics, fonts) must be added to the right directive in the same PR, or the browser blocks it.
- Import `z` from `@/lib/zod`, never from `"zod"` (ESLint `no-restricted-imports` fails otherwise): it turns zod's JIT off, because its `new Function` probe is reported as an `unsafe-eval` violation by the policy.

## Audience measurement (FE-09)

- Matomo self-hosted, same origin: the tracker is `/stats/matomo.js` and `/stats/matomo.php` (Caddy routes them to the `matomo` container, `infra/compose/compose.analytics.yaml`). No new origin, so **the CSP does not change**.
- Build flag `NEXT_PUBLIC_ANALYTICS=matomo` (repo variable `ANALYTICS`, `deploy.yml` and `web.Dockerfile` build args; `NEXT_PUBLIC_MATOMO_SITE_ID`, default 1). Anything else: no banner, no footer link, no script. The e2e build has it on (`playwright.config.ts`, `serve.sh`).
- `lib/analytics/`: `consent.ts` (choice in `fg.consent.v1` = `{analytics, at}`, valid `CONSENT_VALIDITY_MS` from `@fastgo/domain`, provisional; broken storage = no choice), `path.ts` (`analyticsPath` whitelist: public pages and `/commander/*`; account, pro, sign-in, `/d/*` are never measured and `/suivi/<code>` is reported as `/suivi`), `matomo.ts` (`push` is the only door: a no-op without consent; cookieless; `trackPage`, `trackOrderCreated`).
- `components/analytics/consent-banner.tsx` is mounted in the `(site)` and `(cmd)` layouts only; the footer button `manage-cookies.tsx` reopens it. Withdrawing stops every later push at once and drops hits still queued before matomo.js loads; no `optUserOut` (it writes a cookie even cookieless). "commande/creee" counts once per order and tab (sessionStorage `fg.analytics.created`).
- Nothing personal leaves the page: no query, hash, tracking code, token, amount or phone (URL, title and referrer are cleaned). Events: `commande/etape/<step>` per order step page, `commande/creee` once when the confirmation shows an order.
- e2e: every spec starts with a stored refusal (`use.storageState` in `playwright.config.ts`, per `E2E_PORT`); `e2e/analytics.spec.ts` starts from an empty storage and stubs `/stats/*`.

## Google sign-in on the API (ESP-09, #222)

- `NEXT_PUBLIC_GOOGLE_CLIENT_ID` (build arg of `web.Dockerfile`, repo variable `GOOGLE_CLIENT_ID` in `deploy.yml`, fake value in `.env.example`). Empty: `googleAvailable` false, no button, and no Google host in the CSP. Mock mode ignores it and keeps its chooser.
- The button is Google Identity Services (`lib/auth/gis.ts`, popup, ID token, no redirect URI), loaded only when `GoogleApiButton` shows, with the page language. The token goes to `port.googleSession` and, if a step is missing, waits in `AuthFlow` kind `googleToken` (module memory: never storage, URL or log; a reload forgets it).
- New person: 422 `phoneRequired` -> W22 -> SMS check purpose `googlePhone` -> same token + `phone`, `phone_check_id`, `terms_accepted`, `locale`. Known e-mail: 422 `linkCodeRequired` (the SMS is already sent to the account's phone) -> code step -> same token + `link_code`. Messages come from `apiErrors` (403, 401, 503, `otherGoogleAccount`, `termsRequired`); no button on the merchant sign-up tab. Known gap with R103 ("clients and merchants"): the API creates Google accounts as individuals only (#189), so merchant sign-up with Google is not offered in L1; a known merchant still signs in, or joins its account after the SMS code, from `/connexion`. Helmi to confirm.
- The token is dropped on every final refusal (403, `otherGoogleAccount`, `termsRequired`), on success, when the last page of the flow unmounts (`holdGoogleFlow`) and after 50 minutes. A 401 during the phone or link step clears the flow and goes back to the sign-in screen with a message (`setGoogleNotice`). 500, 503 and a cut keep the form for a retry. The web `NEXT_PUBLIC_GOOGLE_CLIENT_ID` must be in the api `GOOGLE_CLIENT_ID`.
- CSP: `src/csp.ts` adds the four GIS sources only with a client id. The api e2e build sets a fake id and stubs the script (`e2e/google-api.spec.ts`); its browser cannot resolve `accounts.google.com`.

## Styling rules (enforced by `pnpm lint`)

- Logical classes only: `ms-* me-* ps-* pe-* start-* end-* text-start text-end`. Never `ml-* mr-* left-* right-*`.
- No hex values here. Use the token classes (`bg-orange`, `text-ink`, `border-line`...). The Tailwind
  palette is replaced by the GOFAST tokens, so default colors such as `bg-blue-500` do not exist.
- Dark mode (ESP-07): the button of the header and "Apparence" in the profile (C09). The choice is in `fg.theme` on the device; no component
  asks which mode is on, except the street map, whose colours are not CSS.

## Installable app (GH-37, FE-13)

- Each language is its own app: `/[locale]/manifest.webmanifest` (`lib/pwa/manifest.ts`, pure, catalog keys `pwa.*`) has `id` and `scope` `/<locale>/`, `start_url` `/<locale>/compte`, `lang`, `dir`. `theme_color` and `background_color` are `PWA_THEME_COLOR` and `PWA_BACKGROUND_COLOR` from `packages/ui` (a unit test keeps them equal to the tokens). `proxy.ts` does not touch the manifest (its matcher skips paths with a dot); `/manifest.webmanifest` and an unknown language are 404.
- The head links come from `generateMetadata` and `generateViewport` of `[locale]/layout.tsx` (manifest, `appleWebApp`, apple-touch-icon, theme-color).
- `/[locale]/installer` (IP01) shows the iPhone (Safari) and Android (Chrome) steps, both always, server rendered, no detection. C01 shows a banner linking to it (`components/account/install-banner.tsx`), hidden when the page runs installed (`display-mode: standalone` or `navigator.standalone`).
- The scope is per language: switching language inside the installed app leaves the scope (Chrome shows its bar). `/installer` is linked only from the C01 banner for now.
- Service worker (`public/sw.js`, scope `/`): web push only (IP02, #177), registered from `/compte/notifications` activation, never on public pages; no fetch handler, so no offline mode. Chrome on Android 108+ installs from the menu without one, so there is still no in-page "Install" button. Every end of a session unsubscribes the browser (`lib/data/session.ts`, local only, not awaited); C01 in the installed app posts a kept subscription again and shows the invitation (`push-invite.tsx`). Push is best effort; the recipient still gets the tracking link by SMS (T02).
- The app icons in `public/brand/` are TEMP, made from the logo mark, until Helmi sends the real icon. Replace the four files with the same names and sizes.

## /dev/ui

`/fr/dev/ui` and `/ar/dev/ui` show every component. It is a 404 in production unless `FG_DEV_UI=1`
(set only for the Playwright build). Add each new `packages/ui` component to it, in fr and ar.

## Testing

`pnpm test:e2e` checks, for fr and ar at 1440 and 360 px: `lang` and `dir`, the font stack,
no horizontal scroll, axe-core (WCAG 2 A/AA), and saves a screenshot. Compare it with
`docs/ui/screenshots/<screen>.jpg` by eye, then list what still differs in the PR.
The references are the 1440 px pages scaled to 1080 px, so compare the 1440 px shots.

`e2e/order-flow.spec.ts` and `e2e/auth.spec.ts` cover W11 to W22: every page in fr and ar at 1440 and
360 px, the 5 steps with the SMS code, the double click and the lost answer (R202), the price lines
and the 15-minute expiry with a fake clock (R204, R205, R207), R101, R103, R104, the step guard, the
draft, `?next=`, and every code case. Tests use `page.clock` and the fixture codes.

`e2e/public-site.spec.ts` covers the public site:

- every page in fr and ar at 1440 and 360 px, the home page in en, metadata and hreflang;
- the tracking, zone check and contact (captcha, 5 MB exactly and 5 MB + 1 byte) flows (the driver application: `e2e/driver-application*.spec.ts`);
- `/suivi`: the URL is the source of truth (search, `?n=` in lower case, bad number, nav link, Back);
- `/fr/suivi` and `/fr/contact` with JavaScript off (the h1 and the form are in the server HTML), and
  forms that take personal data use `method="post"`;
- focus: the captcha and the Suivre button keep it while busy, the confirmation takes it after sending;
- `?type=` on `/contact` (`constructor`, `__proto__` fall back to Question);
- the header at 900, 1000, 1100, 1200 and 1440 px in fr, ar and en: one row, no overlap, no overflow,
  logo 42 px and 44 px buttons from 1200 px, burger menu below 1100 px.

## API layer (#20)

- `lib/api/`: typed client (`openapi-fetch` on `@fastgo/contract`), error mapping, request mapping. `lib/data/ports.ts`: one interface per domain (orders, pricing, auth, profile), `mock-adapters.ts` and `lib/api/*` are the two adapters; `lib/data/index.ts` picks one. Components and `lib/order` use `ordersPort()`, `pricingPort()`, `profilePort()`, `addressBookPort()`, `orderAccountPort()`, `authPort()` and `sharedAuthPort()`, never an adapter.
- `NEXT_PUBLIC_API_DOMAINS` (comma list: auth, orders, pricing, account). Empty = all mock (CI, e2e). An unknown name throws, and so do `account` without `auth`, and any of `auth`, `orders` and `pricing` without the two others (GH-125, GH-158).
- Same origin: the browser calls `/v1/...`; `next.config.ts` rewrites it to the server-side `API_ORIGIN`. `proxy.ts` skips `/v1`. No CORS, no `NEXT_PUBLIC_API_URL`.
- R202 on the api adapter: the draft stores the exact request body next to the key (`pendingSubmit.body`); a retry re-sends those bytes. Over 24 h (key purged) nothing is sent and the "lost" message stays.
- Api-mode e2e: files named `e2e/*-api.spec.ts` run only with `pnpm --filter @fastgo/web test:e2e:api` (`playwright.api.config.ts`: own build in `.next-api` through `NEXT_DIST_DIR`, port 3200, `NEXT_PUBLIC_API_DOMAINS=auth,orders,pricing,account`, `/v1` faked with `page.route`). The default config ignores them. CI job `e2e-api`, three shards. Specs: `auth-api`, `orders-api` (list, detail, cancel, `/suivi`), `profile-api` (profile, hidden screens), `account-home-api` (C01), `address-book-api` (C08, saved pickers, sign-out cache), `order-account-api` (order code, guest, return balance), `order-funnel-api` (W11 to W15 priced and ordered). `public-api` (GH-164: home, services, zones). `contact-api` (FE-06, GH-33: the contact form). `e2e/funnel-api.ts` is the shared fake of the services, zone check and quote routes. Full-stack smoke (GH-183): `e2e-smoke/` with `playwright.smoke.config.ts` (`pnpm --filter @fastgo/web test:e2e:smoke`), no `page.route`: the real stack from `infra/compose` through Caddy at `https://localhost:18443`, CI job `e2e-smoke` (not required); the run guide is in `infra/compose/README.md`. `e2e/fake-api.ts` is a real HTTP server for the reads made during the server render (`API_ORIGIN`, port 3201), which `page.route` cannot answer: only `GET /v1/services`, and a request with `Accept-Language: en` gets a 500 after 1.5 s (the outage and loading tests), so no api spec may expect prices on `/en` home or `/en/services`.
- Fakes follow the contract (GH-183 change 2): api specs import `test` and `expect` from `e2e/contract.ts`, which checks every `/v1` answer the page receives against `packages/contract` after each test (`@fastgo/contract/check`): an unknown route, a status the operation never answers or a body off its schema fails the test. `e2e/fake-api.ts` checks its own answers. Build fake answers with `e2e/contract-fixtures.ts` (`uuid`, `apiError`). A broken answer sent on purpose (robustness test) carries `offContract("reason")` in its fulfill headers; never use it to quiet a stale mock.
- Orders on the api adapter (`lib/api/orders-read.ts`): the API addresses an order by id, the screens by tracking number, so the id comes from `GET /v1/orders?tracking=CODE&limit=1`; the detail timeline comes from `GET /v1/tracking/CODE`. Cancel sends `{accepted_fee}`, plus `accepted_fee_millimes` (the amount the dialog named) only when the fee is `applies` (GH-152, RV-05), and no Idempotency-Key (`x-replay: state`). Confirm is staff-only: the web client has no confirm method. The failure reason is not in the API order and stays empty. Proof of delivery (SUI-05): once a parcel is handed over, the detail also reads `GET /v1/orders/{id}/proofs`, matched by `parcel_id`; images are `/v1/proofs/{id}/image` (same origin, session cookie, plain `<img>`, not `next/image`). A failed read keeps the page and sets `proofsFailed` (notice and retry); a 401 goes to sign-in like the other reads. C03 says what happened (code checked, or photo, or signature and photo), never the level required; erased images without a code leave only the time. The mock has no pictures.
- Cancel on the api adapter (GH-151): the option and the amount before a cancel come from `order.cancel_option`, the amount after it from `order.cancel.fee_millimes`; `CANCEL_FEE_MILLIMES` is the mock's only. A fee with no amount is a `ServerError`; an unknown option offers no cancel. After a failed pickup the API names no amount, so the dialog names none. A 422 `feeRequired` on `accepted_fee` or `accepted_fee_millimes` re-reads the order once (the 422 does not carry the new amount) and asks again; if it still wants the refused fee and amount, that is an error. The button keeps opening with that new offer until the page reads the order again (RV-37). RV-05 (#152): a fee setting changed between the read and the click is refused by the API with nothing written, and the dialog shows the new amount and waits for a click. The mock refuses as the API does, including `applies` on a free order.
- W16 confirmation reads `ordersPort().getConfirmation` once (api: list and order, no tracking). The result carries the status and the cancel data (GH-141); "being checked" is current only for `received`, and a canceled order has no timeline. Gap against the mockup on api: the pickup line is hidden: the adapter does not read `pickup_slot` yet (#140). The slip button downloads `GET /v1/orders/{id}/slip` (CMD-06, CLX1; the mock port keeps the sample file, labelled "(exemple)"). The confirmation e-mail links here with `?from=email`, which is not counted as a new order (FE-09).
- Server text is never shown, only `trace_id` is kept. A 401 goes to `/connexion?next=` with a same-site path only (`signInUrl`). A guest's 401 keeps the order draft. A signed-in person's 401 (`expireSession`) locks it to their `userId` for 30 min (GH-143, `DRAFT_LOCK_MS`): every reader acts as if there is no draft; the same account signing in gets it back with its key and pending body (R202); another account, a staff account, sign-out or 30 min delete it (on the next read at the latest); a new order started meanwhile replaces it. A screen showing it (steps, code step, W17), here or in another tab, takes it off and goes to sign-in as soon as it is locked (`useLeaveWhenLocked`, RV-33). "Annuler" and a stale tab clear only their own unlocked draft (`clearDraft(key)`).
- An answer that comes after the person who asked signed out, or was replaced, is dropped in `lib/api/client.ts` (`PersonLeftError`, a lost answer for the caller), so it cannot reach the next person (GH-143). Every `/v1` call goes through `createApiClient`; `client.door.test.ts` fails on another way out. A screen that navigates after a wait asks `whoAsked()` first. An expired session is not a departure.

### The order funnel under `pricing` (GH-158)

- Every amount comes from the API: `pricingPort()` reads the catalog once per page load, checks a zone and quotes. No amount is computed in the web. `lib/order/funnel.ts` holds what the screens derive from them.
- W11, W12: free text, a délégation from the catalog and an optional map pin (CMD-02, GH-163). The pin decides the délégation (R201), is sent instead of `zone_id` in the zone check, the quote and the order, and an order with two pins can be confirmed alone (R209); without one it arrives "à confirmer". Picking another délégation removes the pin; a changed street keeps it and asks to check it. The search, the map and the check of a located address are in `packages/ui/src/address/` (`@fastgo/ui/address`, shared with the back office; the rules are `@fastgo/domain` `address/`); `components/order/address-combobox.tsx` and `pin-map.tsx` bind them to `pricingPort()` and the catalog. Map: `@fastgo/ui/address/pin-map`, `street-map.tsx` (MapLibre, loaded only when `/tiles/tunisia.pmtiles` answers, see `infra/data/tiles/README.md`; no file or no WebGL: no map, never a pin on an empty ground). Typing never changes the délégation. The text is a combobox of places (`address-combobox.tsx`, `address-search.ts`, `POST /v1/address-searches`; also C08 and P06): from 3 characters after 300 ms, one request at a time, silent when off, slow (4 s) or refused, then none for 30 s. A pick sets the text, the pin and `suggested` (ask to move it to the door); with no map it sets the délégation from `zone_id` (null clears it) and no pin; before the map answers it waits. Api specs get `available: false` from `funnelReply` and find the field with `addressBox` (a combobox). A saved address or recipient fills the text and, when it has one, its pin, whose zone is then checked; C08 and P06 (pickup points) have the same optional map under the address. A pinned point picked on W11 brings its pin, and on `/pro/import` its pin fills the délégation unless the merchant picked one for it. A draft left by the mock loses its zones and quote.
- W13: an option GOFAST has not priced cannot be ticked; one already ticked blocks Continue and is never removed silently. No "from" price: no amount.
- W14: one quote per offer and key (`lib/order/quotes.ts`), asked again only when a priced field changes or 30 s before expiry. An offer not in the catalog is shown disabled.
- W15: every price line (R204), `[PRIX]` for a line with no amount, "TTC" only when `tax_basis` says so. A new price (expiry, 404, 410, `quoteChanged`) shows old and new totals and waits for a click, with a new idempotency key.
- A quote match compares both pins, or the délégations without them, and the declared value (RV-38). A new key only with proof that no order exists (RV-39): a replay refused with 404, 410 or 422. `KEY_REUSED`, 400 and 403 on a replay keep the key and the "lost" message.
- Gaps: pickup and delivery slots are still fixtures (the API may answer `slotInvalid`).

### The public pages under `pricing` (GH-164)

- Home and services read the catalog on the server (`lib/data/public-catalog.ts`), never through `pricingPort()`, which keeps its first read for ever. `connection()` comes before the read, outside it, so nothing is baked at build. Only the price parts wait, behind `Suspense`.
- A good catalog is kept 60 s per server process and per language sent; a failure is never kept; the read gives up after 3 s. These are technical values.
- An offer the API does not list says "Pas encore disponible."; a null value shows its placeholder; no answer shows every placeholder and "prices unavailable".
- Zones: a délégation and `POST /v1/zone-checks`, no street. Home form: street and délégation per side, both optional; `seedFromHome` hands over the délégation and no zone answer, so W11 and W12 check it again.
- A 429 on a zone check shows `apiErrors.TOO_MANY_ATTEMPTS`, also on W11 and W12.
- Price simulator (FE-10, `components/services/price-simulator.tsx`, `/services#simulateur`, API mode only): `pricingPort().quote` with two délégations by name and id, one parcel, no option; no amount is computed here. It sits outside the `Suspense` of the tables. A changed field takes the price off. "Commander" goes through `seedFromSimulator` (nothing confirmed, the order quotes again).
- Order again (CMD-11): `components/order/order-again.tsx` on a finished order (C03 and the app) reads `ordersPort().getOrderCopy`, and `seedFromOrder` (`lib/order/reorder.ts`) makes a new draft (new key; no slot, quote, promo code, payment or terms) with both zones checked. A locked or waiting draft is never touched (R202, GH-143).
- Zones map (FE-10, `components/zones/zone-explorer.tsx`, `zone-map.tsx`, `lib/zones/outline-map.ts`; `Outline` and `boundsOf` from `@fastgo/ui/address`): `GET /v1/zone-outlines` from the browser (limited per IP), our shapes only, no tiles. The map is one image for a screen reader; the list of délégations picks the same zone and stays when the map fails. "© OpenStreetMap contributors" must stay (ODbL).
- Quote request (FE-11, `components/merchants/quote-request-form.tsx`): `contactPort()` with type `quote`; shop, volume and text are written into the message. Shares `use-contact-submission.ts`, `captcha.tsx` and `request-sent.tsx` with the contact form.
- Home form layout (GH-166): one row per address as in the mockup (label, "Rue, quartier ou ville" placeholder, ring and dot route marks), the délégation beside the street from `md` and under it on a phone, one hint under both rows. The délégation has no visible label: its group and `aria-label` name it and its empty choice reads "Délégation". The logic is `useDelegationAddress` (`components/order/delegation-field.tsx`, the catalog and texts over `useLocatedAddress`), shared with W11 and W12.
- Gaps: with JavaScript off the streamed prices stay on "loading" on the API; the home form has no "use my position" button (the mockup shows one; no route or rule for it).

### The order flow under `auth` (GH-125)

- `orderAccountPort()` answers from `GET /v1/me`, asked again when the review or code step opens and at the click. No code only when `phone_verified` is true and `me.phone` equals the sender phone in full. A failed call sends nothing, and the review says so, also when the code step could not read the account. The SMS note shows only when a code is needed (a guest included).
- Otherwise the code step uses `/v1/phone-checks` (purpose `order`) and `createOrder` carries `phone_check_id`. The id is held in memory (`lib/order/phone-proof.ts`): a reload before sending asks a new code. A refusal keeps it unless the API refuses the proof itself (RV-31). Its only stored copy is inside the pending request body of the draft, and leaves with it, also on sign-out and account change. A locked draft (GH-143) keeps that body; without a pending request, a new code is asked after signing in again.
- CMD-03: a guest (401 and no session copy) gets the code; a 401 that ends a session still goes to sign-in (GH-143). `createOrder` with `phone_check_id` makes the light account and its 201 sets the cookie, read at once (`refreshSession`). 422 `accountExists` on `sender.phone` shows the sign-in card on the code step and on the review; the draft is kept.
- R202: `submitOrder` asks `GET /v1/me` who the API will take the order from (the cookie, not the stored copy; a dead session with a proof is a guest there, never a 401). `pendingSubmit.owner` keeps who sent the first attempt, null for a guest. A retry goes out as the same sender: an account that is not signed in any more signs in first, a guest who signed in since sends without the cookie. Only that sender's refusal allows a new key.
- A replayed 201 sets no cookie (R202), and the read can fail: the tab remembers the number (`lib/order/placed-here.ts`) and W16 shows it without reading the order, with a link to choose a password.
- R605: the review step reads `GET /v1/me/balance` (private customers only) and warns about the unpaid return fees. A failed read shows nothing: the API still refuses a cash order (422 `returnFeeDue`), and the step then asks again.

### C01 on the API (GH-149)

- `homePort()` (`lib/api/home.ts`, under `account`) reads `/v1/me` for the first name and two filtered lists: every page of the orders in progress (bounded, an error rather than a cut list) and one page of the last 3 that ended, canceled excluded. No full history read.
- ESP-03: the amount to settle is `amount_due_millimes` of `GET /v1/me/balance`. A failed read fails the screen, so a missing amount never looks like nothing owed.
- Gap: the API sends `eta_at: null` today. The ETA line is hidden then and shows when a time is there (the mock keeps its `[HEURE]` placeholder).

### The `account` switch plan (20-d)

Rule: `ProfilePort` has capability flags. A screen with no API route is hidden on the api adapter (`FeatureGate`, nav filter), says "not available yet", and never shows mock data (RV-28). Each hidden screen has an api e2e test that fails if mock data renders.

| Screen / port                                                            | With `account` on                                                                                                                                                                                                                                                                                                                                                                                                           | Waits for                                      |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| C09 name, language, notifications, phone (`ProfilePort`)                 | on the API (`GET`/`PATCH /v1/me`)                                                                                                                                                                                                                                                                                                                                                                                           | none                                           |
| C09 e-mail row, ESP-01                                                   | on the API (`POST /v1/me/email-checks`, `PUT /v1/me/email`; a lost PUT answer is settled by one `GET /v1/me`); the profile says "Vérifié" or "Non vérifié" (`Me.email_verified`)                                                                                                                                                                                                                                            | none                                           |
| C09 close account                                                        | on the API (`DELETE /v1/me`, GH-160): the dialog asks for the password, or for an SMS code (`POST /v1/me/closing-codes`) when `Me.password_set` is false                                                                                                                                                                                                                                                                    | none                                           |
| C09 Google card                                                          | hidden                                                                                                                                                                                                                                                                                                                                                                                                                      | Google on the API (#9)                         |
| C08 address book, saved pickers in the order flow (`addressBookPort()`)  | on the API (`/v1/me/addresses`, `/v1/me/recipients`; `cache: "no-store"` on every call, no mock rows, one error screen if either GET fails)                                                                                                                                                                                                                                                                                 | none                                           |
| C06, C07 claims (`ClaimsPort`)                                           | on the API (`/v1/tickets`, files on `/v1/ticket-attachments`: uploaded one at a time as they are picked, sent by id; no invoice, no declared value: the contract has none; the cap counts the text as sent)                                                                                                                                                                                                                 | none                                           |
| C04, C05 invoices, `/pro/factures` (`invoicesPort()`)                    | on the API (`/v1/invoices`, `no-store`, PDFs, receipt and credit notes; see "The invoices")                                                                                                                                                                                                                                                                                                                                 | none                                           |
| P06 pickup points, P07 team (`merchantPort()`)                           | on the API (`/v1/me/pickup-points`, `/v1/me/team`; `cache: "no-store"`, no mock rows). The team is for an `admin` (`Me.role`) only (H5); a `user` reads the points, without the write buttons. The API checks again. Gaps against the mockups: no collection hours or "Dernière activité" (not in the data model). "Par défaut" is `is_default` (ZC10): an admin chooses it, the order form and the import fill it in first | none                                           |
| C01 home (`homePort()`)                                                  | on the API (see "C01 on the API")                                                                                                                                                                                                                                                                                                                                                                                           | an amount-to-settle route; an ETA from the API |
| Company page `/pro/entreprise` (`merchantPort()`)                        | on the API (`GET /v1/me/company`, `PATCH /v1/me/company` for the tax number and the billing address (WA2), `GET /v1/contracts`: the approved one, else "pending" when a draft exists, never a draft's terms; team and pickup points give the counts). For an `admin` only (H5), `GET /v1/contracts` too. Read only: staff change the company (DR13)                                                                         | none                                           |
| Order flow account reads (`orderAccountPort()`, under `auth`)            | on the API (see "The order flow under `auth`")                                                                                                                                                                                                                                                                                                                                                                              | a return-balance route (R605)                  |
| Sign-up "add an e-mail later" link (`code-page.tsx`, to `/compte/email`) | lives under `auth`; the page it opens is on the API under `account`                                                                                                                                                                                                                                                                                                                                                         | none                                           |

Notifications: one `PATCH` at a time, built from the latest wanted state (`lib/data/prefs-queue.ts`).

### The merchant money screens and the import (MER7)

- `merchantMoneyPort()` and `orderImportPort()` follow `account`. Types are the contract's; no mock row on the api (RV-28). The mock import reads no file and has no PDF link.
- The import keeps the file's bytes in memory for both sends. After an unknown answer the same key and request are sent again (R202); a changed price (`quoteChanged`) runs a new check and waits for a click.
- Gaps against the mockups: no in-place line edit (the report has no phone or address), no "Traiter" (no filter for the parcels to decide on), no company name on P01 (no route gives it), no tax wording on the estimate (the report has no tax basis), pickup slots are the example fixtures.

### The merchant's orders (RC1)

- `/pro/commandes` and its detail are C02 and C03 with `space="merchant"` (`lib/account/order-space.ts`): change both spaces in one place. A company can have thousands of orders, so the merchant's list is `bounded`: it reads one period (`periodOf`: the last 30 days, or one Tunis month) with `from` and `to`; a full tracking number is also asked by itself, whatever its date. The COD shows when there is some.
- After the pickup a merchant goes to a claim, as a customer does, in its own pages (RC2).

### The merchant's claims (RC2)

- `/pro/reclamations`, `nouvelle` and `[ref]` are C06 and C07 with `space="merchant"` (`ORDER_SPACES[space].claims`). Every member reads and writes the company's claims; the account's messages are signed "Votre entreprise".
- A company may have thousands of orders: without `?commande=` a new claim takes a typed tracking number and `ClaimsPort.context` reads no order list. With `?facture=` (RC4, admins only: it is ignored for a `user`) an invoice of one order preselects it; with several, no radio list: the number is typed and one that is not on the invoice is refused in the form.

### An order that is followed (SUI-01, GH-616, GH-617)

- `eta_at` at midnight in Tunis is the end of the day before (Standard, migration 0051): show it with `ArrivalTime` (`components/arrival-time.tsx`), never `DateTime`.
- `useOrderDetail` reads an order again every 30 s until it is in transit (`lib/data/order-watch.ts`), then `watchDriver` takes over: the live channel sends customers no order status.

### The invoices (RC4, ESP-05, EX09)

- `/compte/factures(/[number])` and `/pro/factures(/[number])`. The detail is one screen, `InvoiceDetailView`, and the rows one table, `InvoicesTable`, both with `space` (default `customer`, which `apps/client` uses).
- H5 (GH-600): a company's invoices, statements, COD, contracts, team and company page are for its `admin`s. The API answers a `user` 403 ACCESS_DENIED (RLS 0173 behind it for the money reads only; for the contracts, the team and the company page the service is the one guard) and `cod: null` on the dashboard. `AdminOnly` (`components/pro/admin-only.tsx`) on `/pro/factures`, `/pro/releves`, `/pro/cod`, `/pro/equipe` and `/pro/entreprise` shows a notice and mounts nothing, so no call is made; the nav entries are hidden, P01 has no COD or balance tile and the generic title, the import reads no balance and asks `/v1/me` whether the contract is approved (`merchantPort().accountAllowed`, never the terms), and the mock ports refuse a `user` too.
- A company has no `/v1/me/balance`: "Factures à régler" adds `due_millimes` over every page of the unpaid and partial invoices (an error, never a partial sum; no return fees). The list reads pages of 25 with "Afficher plus"; `?mois=YYYY-MM` sends Africa/Tunis dates to `from` and `to` (not `periodOf`, which is in UTC days).

### The contact form under `orders` (FE-06, GH-33)

- `contactPort()` (`lib/data/index.ts`) follows the `orders` flag: the form is public, auth, orders and pricing go together, so `orders` means "the deployed API is used". Api adapter `lib/api/contact.ts`: `POST /v1/contact-requests`, multipart built field by field from the form state (no file part, no empty `tracking_code` part), one `Idempotency-Key` per attempt (`lib/contact-key.ts`: kept after a cut, 503, 429 or any refusal, new after the ticket and after a 409). Every answer is mapped (201, 400 fields, 413 from Caddy, 422 captcha or tracking code, 409, 429 with Retry-After, 503/500/cut).
- `driverApplicationPort()` (W08, FE-05) follows `orders` too (`lib/api/driver-application.ts`). The papers go up one at a time as picked (`lib/driver/paper-queue.ts`, photos shrunk by `shrink-photo.ts`); a reload is survived by one `sessionStorage` key with no file or file name (`application-draft.ts`); after a lost answer to the send the fields are locked, since the API ignores a second body.
- Captcha on the api: `components/contact/captcha-altcha.tsx`, the self-hosted ALTCHA widget (`altcha` 2.3.0, the v1 protocol of the api's altcha-lib 1.4.1; 3.x speaks another protocol), external build, challenge from `/v1/captcha-challenges`, worker bundled from `altcha/worker`, text from `contact.captcha`. No CSP change: the worker and the style come from this origin. The widget is reset after a 422 captcha only; other refusals keep the answer (the API checks the captcha after the 400 and 429 checks). Mock mode keeps `captcha-mock.tsx`.
- The success text on the api says the reference on screen is the acknowledgement (Helmi, #27): no SMS or e-mail is promised, the API sends none. The 409 text only says the request could not be matched with an earlier one and to send it again (the fingerprint includes the single-use captcha answer, so the form may not have changed). Review round 1 (GH-33): the phone goes out as `normalizePhone` (E.164, the contract's `PhoneE164`); the contact client waits `CONTACT_TIMEOUT_MS` (90 s, the API's 60 s multipart read deadline plus 30 s) because the timer covers a 5 MB upload; name over 100 and message over 2,000 code points are refused on the field (`nameTooLong`, `messageTooLong`, domain constants), and a 400 `maxLength` maps to the same codes; a 429 on `GET /v1/captcha-challenges` shows the wait from Retry-After (widget `customfetch`); the ALTCHA (and bundled Svelte) MIT notice is `public/third-party-licenses.txt` (the minifier drops licence comments), pointed to by `data-licence` on the widget group and checked by a unit test and by `contact-api` e2e.

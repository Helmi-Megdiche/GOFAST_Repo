# apps/client: the customer's Android app (APP-01, `@fastgo/client`)

A Vite SPA in Capacitor, set up as apps/driver. App id `tn.gofast.client`, name "Apex Delivery" (`BRAND.short`; the id is a working name, PROVISIONAL). Private customers only; merchants use the website. No Google button: Google refuses a sign-in in a WebView, a native one is a later slice.

## The website's screens are reused
- `@/` is `apps/web/src`, `~/` is this app (`vite.config.ts`, same in `tsconfig.json` `paths`). `src/shims/` answers `@/i18n/navigation`, `next/*` and `next-intl`.
- Texts: the groups listed in `@fastgo/i18n/client`, never `messages` from `@fastgo/i18n` in app code. A website screen that reads a new group does not compile here until its group is added there.
- The app keeps the **website's paths** (`/fr/compte`, `/fr/connexion`, `/fr/commander`), so links in those screens work.
- `src/web-screens.test.ts` packs the website's client-space folders: a change there that the app cannot pack fails it. turbo.json makes the client's tasks depend on `apps/web/src`.
- A web component that needs a new `process.env.NEXT_PUBLIC_*` needs it in `vite.config.ts`.

## Modes
- `vite build` is always on the API (`auth,orders,pricing,account`), at `VITE_FG_API_ORIGIN` (bad or missing: everything "unavailable", nothing sent). The website's mock adapters and fixtures are replaced by empty modules (`SHOWN_EXAMPLES` in `vite.config.ts` keeps the placeholders people see); `check:dist` fails a bundle that holds them or the dev token store.
- DEV (`vite`, or `VITE_FG_DEV=1`): `VITE_FG_MOCK=1` runs on the website's mock. Without it, a plain browser keeps the token in sessionStorage and calls its own origin (`FG_API_ORIGIN` proxies `/v1`).
- `android:devapk` (mock), `android:apiapk` (real API). `FG_CAP_WEBDIR` picks `dist` or `dist-devapk`.
- Staging is behind a password: `FG_STAGING_PASS` (shell or `.env.local`, 64 hex, the server's `STAGING_CLIENT_PASS`) goes into a DEV build on the API, which sends it as `X-Gofast-Staging-Pass` on every native call. That APK holds a secret: do not pass it on. A release build never holds it (`check:dist`).

## Session
- Token in memory and Android Keystore only (`@fastgo/native/session-token`, prefix `gofast.client.`). `lib/session.ts`: start, sign-in (`POST /v1/app/sessions`), sign-out. `lib/app-fetch.ts` adds the token and wipes it on a 401 that answered the current one; a 401 for an older token is turned into a lost answer.
- `lib/app-session.ts` calls `setApiTransport` before the website's data layer makes a client.
- A proved number whose sign-in got a 429, a 500 or no answer keeps its proof in memory (`screens/sign-in.tsx`): the next tap retries it, with no second SMS.
- A display copy without a token is signed out. Storage keys: `fg.client.locale`, `fg.client.welcomed`, the website's `fg.mock.session` (display copy) and `fg.theme`.

## Files (APP-04)
- A link or `<img>` on `/v1` has no session here: use `ApiFileButton` / `ApiImage` (`@/components/api-file`). A caller of `createApiClient` that wants bytes sends `Accept: application/octet-stream`.
- `lib/file-viewer.ts` and `FileViewerPlugin.java`: one file in `cache/opened/`, emptied at start and whenever the token is set or cleared.
- Screens that need a person go under the `SignedIn` layout route.
- Live channel (APP-05): `lib/live.ts` sets the transport's `live` (API origin, token in the subprotocols); the website's `connectAccountLive` uses it.

## Screens
AC01 to AC20 (base, home, order in five screens, confirmation, orders, tracking, proof, rating, notifications, invoices, help and claims, account, address book), AC22, AC23, contact, legal documents, not found.

## Notifications (APP-04, `compte/notifications`)
- Off until both sides have their settings: `google-services.json` of the Firebase app `tn.gofast.client` in `android/app/` (git-ignored; without it the build works and the screen says unavailable; on GitHub the APKs take it from the repository secret `CLIENT_GOOGLE_SERVICES_JSON`), and `FCM_PROJECT_ID`, `FCM_CLIENT_EMAIL`, `FCM_PRIVATE_KEY` on the server (`infra/servers/README.md`).
- `lib/push.ts`, `PushPlugin.java`, `PushService.java`. The server sends data only; the service shows it while the person has them on. Every end of a session turns them off (`endingPush` in `lib/app-session.ts`), and the next person turns them on again.
- The token is the Firebase installation id (`register()`/`onRegistered`, `firebase_messaging_installation_id_enabled`), not the deprecated registration token.
- The list under the switch is built from the 8 newest orders and their public history (`listNews`, limits PROVISIONAL). No invoice line and no unread mark: not in our data.
- Unproven: no Firebase project exists, so the Java, compiled by CI, never ran on a phone, and no message went through Google. To check on a device: the first and the second `register()` answer with `onRegistered`, `unregister()` calls `onUnregistered`, a tap on a notification with the app closed and open.

## Account screens (XC13, APP-06)
- `components/signed-in.tsx` guards them; `PerAccount` (`components/page.tsx`) remounts them for another account.
- Claim screens sit in `AppFrameProvider` (`@/components/account/app-frame`): no second back link, and "Prendre une photo", shrunk by `@fastgo/native/photo` before the upload.
- The captcha and the contact request are public routes (`lib/app-fetch.ts`). No "Appeler": GOFAST has given no number.
- The invoice screens are the website's (`components/account/invoice-*.tsx`, `space` left at `customer`): a change there changes the app.
- A photo taken for a claim is written by Capacitor in the app's `Pictures` folder: `FileViewerPlugin.clear` empties it too.
- Closing the account (ESP-02, R105): last row of `screens/account.tsx`, the website's `CloseAccountDialog`. `lib/app-fetch.ts` wipes the token on the 204 of `DELETE /v1/me`; then the sign-in.

## Ordering (XC11, APP-02, APP-03)
- `screens/order.tsx` mounts the website's steps inside `OrderChromeProvider` (`@/components/order/step-chrome`). `useAppChrome()` tells a step that it runs here: price row and button in a sticky bottom bar, title and "n sur 5" in the app's header, no link to a page the app lacks. With no provider the website is unchanged.
- The collection slot starts as the first one and is chosen on step 4 (AC09), which asks a new quote (R207).
- Entry: `lib/prepare-sender.ts` fills the sender from the profile and the first saved address, so a pinned one opens step 2. `lib/frequent.ts` ranks the saved recipients by their orders of the last 30 days (PROVISIONAL).
- Order again (CMD-11): the finished order's button is the website's `OrderAgain` with `inApp`: it sets the first pickup slot, so `/commander` opens on the offers at today's price.
- Contacts: `ContactPickerPlugin.java` opens Android's picker for one number, so no permission.
- The map reads `/tiles/tunisia.pmtiles` from the API's server (`setTilesOrigin`); Caddy allows another origin on that file only.
- Home is the root: Android Back leaves the app there (`lib/back.ts`).

## Orders and tracking (XC12, APP-04, APP-05)
- `screens/orders.tsx` (AC12), `order-detail.tsx` (AC13 running, AC14 over) and `order-rating.tsx` (AC15) compose pieces exported by `@/components/account/order-detail` and `orders-list`: change the piece, not a copy.
- `lib/orders-url.ts`: no `?statut=` is "En cours" (`statut=toutes` is "Toutes"); the app's "En cours" keeps a failed pickup (`forApp`).

- SUI-08: the driver's row has a call button (`CallDriver` from the website) when the server says `can_call`. Nothing dials from the phone: the server rings both sides.

## On the phone (GH-609 to GH-617)
- The clock is drawn over the page: a screen's top element takes `UNDER_CLOCK` (`components/screen-header.tsx`), or its text scrolls under the clock.
- Android multiplies font sizes and line heights by the phone's text size (up to 2), not px or rem lengths: no fixed height around text. `e2e/phone-display.spec.ts` checks every screen of `screen-list.ts` at 1.3, 1.6 and 2.
- Android Back closes the open `<dialog>` first (`components/android-back.tsx`).
- The splash icon holds its own white circle: no phone's icon mask is relied on.

## Tests and CI
- `pnpm --filter @fastgo/client test:e2e` (`e2e/`, 360 and 412 px): two builds side by side, the app on the API with `/v1` answered by `page.route` fakes (`e2e/helpers.ts`), and the mock build. CI job `e2e-client` (two shards); `apps/client/*` is "code only" in `.github/scripts/changes.sh`.
- Screenshots of every screen (fr, ar, en, light and dark), on request: `CLIENT_SHOTS=<folder> pnpm exec playwright test shots --project=phone-360`.
- APKs: the workflow "Android debug APK (client app)" (`.github/workflows/android-client.yml`, job in `android-apk.yml`), artifacts `gofast-client-DEV-mock-apk` and `gofast-client-DEV-api-apk`, kept 7 days, not a required check.

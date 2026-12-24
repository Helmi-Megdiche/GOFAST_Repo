# apps/client: the customer's Android app (APP-01, `@fastgo/client`)

A Vite SPA in Capacitor, set up as apps/driver. App id `tn.gofast.client`, name `GOFAST` (working names, PROVISIONAL). Private customers only; merchants use the website. No Google button: Google refuses a sign-in in a WebView, a native one is a later slice.

## The website's screens are reused
- `@/` is `apps/web/src`, `~/` is this app (`vite.config.ts`, same in `tsconfig.json` `paths`). `src/shims/` answers `@/i18n/navigation`, `next/*` and `next-intl`.
- The app keeps the **website's paths** (`/fr/compte`, `/fr/connexion`, `/fr/commander`), so links in those screens work.
- `src/web-screens.test.ts` packs the website's client-space folders: a change there that the app cannot pack fails it. turbo.json makes the client's tasks depend on `apps/web/src`.
- A web component that needs a new `process.env.NEXT_PUBLIC_*` needs it in `vite.config.ts`.
- XC11 (ordering), XC12 (orders and tracking) and XC13 (invoices) mount the website's screens as routes in `src/app.tsx` and add their tabs to `TABS` in `components/tab-shell.tsx`.
- For XC13: `components/account/invoices-list.tsx` calls the mock `listInvoices` directly, not a port.

## Modes
- `vite build` is always on the API (`auth,orders,pricing,account`), at `VITE_FG_API_ORIGIN` (bad or missing: everything "unavailable", nothing sent). The website's mock adapters and fixtures are replaced by empty modules (`SHOWN_EXAMPLES` in `vite.config.ts` keeps the placeholders people see); `check:dist` fails a bundle that holds them or the dev token store.
- DEV (`vite`, or `VITE_FG_DEV=1`): `VITE_FG_MOCK=1` runs on the website's mock. Without it, a plain browser keeps the token in sessionStorage and calls its own origin (`FG_API_ORIGIN` proxies `/v1`).
- `android:devapk` (mock), `android:apiapk` (real API). `FG_CAP_WEBDIR` picks `dist` or `dist-devapk`.

## Session
- Token in memory and Android Keystore only (`@fastgo/native/session-token`, prefix `gofast.client.`). `lib/session.ts`: start, sign-in (`POST /v1/app/sessions`), sign-out. `lib/app-fetch.ts` adds the token and wipes it on a 401 that answered the current one; a 401 for an older token is turned into a lost answer.
- `lib/app-session.ts` calls `setApiTransport` before the website's data layer makes a client.
- A proved number whose sign-in got a 429, a 500 or no answer keeps its proof in memory (`screens/sign-in.tsx`): the next tap retries it, with no second SMS.
- A display copy without a token is signed out. Storage keys: `fg.client.locale`, `fg.client.welcomed`, the website's `fg.mock.session` (display copy) and `fg.theme`.

## Screens
AC01 to AC05 (base), AC19, AC22, AC23, legal documents, not found.

## Tests and CI
- `pnpm --filter @fastgo/client test:e2e` (`e2e/`, 360 and 412 px): two builds side by side, the app on the API with `/v1` answered by `page.route` fakes (`e2e/helpers.ts`), and the mock build. CI job `e2e-client` (two shards); `apps/client/*` is "code only" in `.github/scripts/changes.sh`.
- Screenshots of every screen (fr, ar, en, light and dark), on request: `CLIENT_SHOTS=<folder> pnpm exec playwright test shots --project=phone-360`.
- APKs: the workflow "Android debug APK (client app)" (`.github/workflows/android-client.yml`, job in `android-apk.yml`), artifacts `gofast-client-DEV-mock-apk` and `gofast-client-DEV-api-apk`, kept 7 days, not a required check.

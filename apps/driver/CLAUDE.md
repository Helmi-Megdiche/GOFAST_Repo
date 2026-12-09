# apps/driver

The GOFAST driver app (LIV-*): React 19 in a Vite SPA, to be wrapped by Capacitor on Android and installed as a PWA on iPhone.
Owner: Helmi. Read the root `CLAUDE.md` first. This file only covers what is specific to this app.
App id `tn.gofast.driver`, app name `GOFAST Livreur` (a working name, see `capacitor.config.ts`).

## Stack

Vite 8, React 19, react-router 8 (`BrowserRouter`, SPA), use-intl 4 (the same catalogs as the web, namespace `driverApp`),
Tailwind CSS v4 with the `@fastgo/ui` theme and components, TypeScript strict, vitest (happy-dom), Playwright + axe-core.
Everything runs on mock data: there is no driver route in `packages/contract` yet, so no API call and no contract change.

Not in D0 (later PRs): missions, alert, scan, proof, cash, offline queue, location, permission screens (AL02, IP03 to IP06),
earnings and planning (LIV-11 is L2: no "Gains" tab), dark mode (L2: no "Apparence" screen), the native `android/` folder
(`npx cap add android` comes with D5), the service worker and the web manifest (D5).

## Folder layout

```
apps/driver/
├─ capacitor.config.ts        appId, appName, webDir "dist". No android/ folder.
├─ index.html                 <html lang dir> are set by the app on every navigation (components/locale-layout.tsx)
├─ public/brand/              logo-dark.png (navy), logo-light.png (copied from apps/web/public/brand)
├─ e2e/                       Playwright: helpers.ts, screens.spec.ts, sign-in.spec.ts, session.spec.ts
├─ playwright.config.ts       builds with VITE_FG_DEV=1, serves `vite preview` on :3110, projects phone-360 and phone-412
└─ src/
   ├─ main.tsx, app.tsx       router and the route table (French slugs in every language)
   ├─ globals.css             Tailwind + the @fastgo/ui theme; the four font variables are system stacks (see Fonts)
   ├─ components/             locale-layout (lang, dir, IntlProvider), shell (top bar + tabs), require-session (guard), skip-link
   ├─ screens/                sign-in (AL01 + unknown device), home (AL03), profile (AL20), language (AL22), not-yet, not-found, dev
   └─ lib/
      ├─ data/                ports.ts (DriverAuthPort, DutyPort), index.ts (picks the adapter), mock/*, fixtures/drivers.ts
      ├─ guard.ts             where an unsigned visit goes, and which ?next= is followed
      ├─ locale.ts            last chosen language, locale from a path
      ├─ storage.ts, clock.ts, dev.ts
```

The pure rules are in `packages/domain/src/driver/` (`@fastgo/domain`): `constants.ts` (PIN length, attempts, lock time: all
unsourced) and `pin.ts` (format, wrong-attempt count, lock and unlock, with the time as an argument).

## Commands

From the repo root: `pnpm --filter @fastgo/driver <script>`.

| Script | What it does |
|---|---|
| `dev` | Vite dev server on http://127.0.0.1:3010 (the dev-only enrolment screen is on) |
| `build` | `vite build` into `dist/` (Turborepo caches `dist/**`) |
| `preview <port>` | serves `dist/` on that port, for example `pnpm --filter @fastgo/driver preview 3110` |
| `lint` | ESLint, shared React base of `@fastgo/config` (logical CSS only, no hex colors, hooks and a11y rules) |
| `typecheck`, `test` | `tsc --noEmit`, vitest |
| `test:e2e` | Playwright: build with `VITE_FG_DEV=1`, preview on **3110**, phone widths 360 and 412 px, fr and ar, axe-core |

Local e2e in the lead's cloud workspace: `export PLAYWRIGHT_BROWSERS_PATH=/root/.cache/ms-playwright`. The app has no web fonts, so
no font server is needed. CI job: `e2e-driver` in `.github/workflows/ci.yml`; `apps/driver/*` is "code only" in
`.github/scripts/changes.sh` (no web shards).

## Fonts

D0 loads no web font (no Google fetch, no next/font). `globals.css` sets `--font-inter`, `--font-poppins`, `--font-arabic` and
`--font-jetbrains-mono` (the variables the `@fastgo/ui` tokens read) to system stacks. A later PR bundles the real fonts.
The logo files are the PNG of the web app and still read "FASTGO"; the brand name in text is GOFAST.

## Languages

`/` goes to the last chosen language (`fg.driver.locale`) or `/fr`. Routes are `/:locale/...` with `fr | ar | en`; an unknown first
segment is a not-found screen in the last chosen language. `<html lang dir>` is set in `components/locale-layout.tsx`, the only place.
Strings: `useTranslations("driverApp...")`; keys live in `packages/i18n` in the namespace `driverApp` (the namespace `driver` is the
public "become a driver" form: do not touch it). Add each key in fr, en and ar, then `pnpm --filter @fastgo/i18n ar-review`.
Numbers passed to messages are strings, so Arabic keeps Latin digits. The keypad, the PIN boxes and the time of the lock are `dir="ltr"`.

## Mock data rules

- Ports in `lib/data/ports.ts` (`DriverAuthPort`, `DutyPort`); the mock adapters in `lib/data/mock/*` are the only ones; `lib/data/index.ts`
  picks the adapter. Screens use `driverAuthPort()` and `dutyPort()`, never an adapter.
- Ports return codes, ids, epoch ms and ISO UTC dates. Never display text.
- Mock tables live in localStorage. Anything damaged reads as missing (no throw, nothing granted). A write that fails is an error, never
  "it worked". Fail closed: if the PIN count cannot be stored, nobody signs in.
- **Storage keys (all of them):**

| Key | Content |
|---|---|
| `fg.driver.locale` | `fr`, `ar` or `en`: the language chosen last (AL22) |
| `fg.driver.deviceId` | UUID of this device, created on first launch (`crypto.randomUUID`); kept at sign-out |
| `fg.driver.session` | `{driverId, firstName, deviceId}`. No PIN. Read again against the tables on every use (the device must be enrolled for that driver, and the first name is read from the driver record) |
| `fg.driver.mock.devices` | `{deviceId: driverId}`: the devices known to the mock "server" |
| `fg.driver.mock.pinState` | `{driverId: {failedAttempts, lockedUntil}}`: the PIN count and lock, per driver. No PIN |
| `fg.driver.mock.duty` | `{driverId: {onDuty, since}}`: per driver (LIV-02) |

- Fixtures (`lib/data/fixtures/drivers.ts`, fake): Sami (the driver of the mockups) and Amine (a second driver, for the tests that two drivers
  never share a count, a session or a duty state). Their PINs are compared inside the mock only: never shown, stored or logged.
- Unsourced values (PIN length 4, 5 wrong PINs, 15 minutes lock) are in `packages/domain/src/driver/constants.ts`, marked `unsourced, ask GOFAST`.

## What D0 covers (GH-49 part 1)

- LIV-01: AL01 sign-in on a known device (greeting, PIN boxes, keypad and physical keyboard, wrong-PIN count, lock until a time shown in
  Africa/Tunis, unlock by time), the unknown-device message, the session guard (every screen except AL01, AL22 and not-found; the target is kept
  in `?next=`, same-site paths only), AL22 language (from the profile and from AL01), AL20 profile (first name, language row, sign out; sign-out
  keeps the device id).
- LIV-02: AL03 duty switch (hors service / en service), mock only: **no location, no permission prompt**. The text "Votre position sera
  partagée" is the mockup's; nothing is shared in D0.
- The Missions tab is AL03 (the duty screen); when on duty it says the list is not available yet. Caisse is a "not available yet" screen
  until D4. There is no Gains tab.

## Dev-only enrolment

The real way a device becomes "known" is not in the cahier (open question below). Until it is, `/:locale/dev` has one button that marks
this device as known for the fake driver Sami. It exists only in `vite dev` and in a build made with `VITE_FG_DEV=1` (the Playwright
build); `lib/dev.ts` decides, and a unit test checks the flag values.

## Open questions (for GOFAST)

1. How is a device enrolled (who enrols it, how is it revoked, how many devices per driver)? The cahier only says "appareil reconnu".
2. PIN length (4 is the mockup), wrong attempts before the lock (5 is a proposal), lock time (15 minutes is a proposal), and how a PIN is
   reset ("Code oublié ? Appelez votre responsable").
3. The manager's phone number: `[TÉLÉPHONE]` is shown on the unknown-device screen.
4. The app name of the store listing (`GOFAST Livreur` is a working name).
5. Is an automatic sign-out after a time wanted?

## What comes next

D1 missions and alert, D2 pickup and scan, D3 proof and location, D4 cash, D5 offline queue, service worker, manifest and the Capacitor android project.

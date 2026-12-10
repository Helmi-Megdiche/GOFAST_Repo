# apps/driver

The GOFAST driver app (LIV-*): React 19 in a Vite SPA, to be wrapped by Capacitor on Android and installed as a PWA on iPhone.
Owner: Helmi. Read the root `CLAUDE.md` first. This file only covers what is specific to this app.
App id `tn.gofast.driver`, app name `GOFAST Livreur` (a working name, see `capacitor.config.ts`).

## Stack

Vite 8, React 19, react-router 8 (`BrowserRouter`, SPA), use-intl 4 (the same catalogs as the web, namespace `driverApp`),
Tailwind CSS v4 with the `@fastgo/ui` theme and components, TypeScript strict, vitest (happy-dom), Playwright + axe-core.
Everything runs on mock data: no API call and no adapter yet. The driver routes are in `packages/contract` (merged, #186) and the mock answers like them.

Not in D0 (later PRs; missions and the alert came with D1): scan, proof, cash, offline queue, location, permission screens (AL02, IP03 to IP06),
earnings and planning (LIV-11 is L2: no "Gains" tab), dark mode (L2: no "Apparence" screen), the native `android/` folder
(`npx cap add android` comes with D5), the service worker and the web manifest (D5).

## Folder layout

```
apps/driver/
├─ capacitor.config.ts        appId, appName, webDir "dist". No android/ folder.
├─ index.html                 <html lang dir> are set by the app on every navigation (components/locale-layout.tsx)
├─ public/brand/              logo-dark.png (navy), logo-light.png (copied from apps/web/public/brand)
├─ e2e/                       Playwright: helpers.ts, screens.spec.ts, sign-in.spec.ts, session.spec.ts, missions.spec.ts, alert.spec.ts
├─ playwright.config.ts       builds with VITE_FG_DEV=1, serves `vite preview` on :3110, projects phone-360 and phone-412
└─ src/
   ├─ main.tsx, app.tsx       router and the route table (French slugs in every language)
   ├─ globals.css             Tailwind + the @fastgo/ui theme; the four font variables are system stacks (see Fonts)
   ├─ components/             locale-layout (lang, dir, IntlProvider), shell (top bar + tabs), require-session (guard), skip-link
   ├─ screens/                sign-in (AL01 + unknown device), home (AL03 and AL04), profile (AL20), language (AL22), not-yet, not-found, dev
   └─ lib/
      ├─ data/                ports.ts (DriverAuthPort, DutyPort, MissionPort), index.ts (picks the adapter), mock/*, fixtures/drivers.ts
      ├─ guard.ts             where an unsigned visit goes, and which ?next= is followed
      ├─ locale.ts            last chosen language, locale from a path
      ├─ storage.ts, clock.ts
```

The pure rules are in `packages/domain/src/driver/` (`@fastgo/domain`): `constants.ts` (PIN length, attempts, lock time: all
unsourced) and `pin.ts` (format, wrong-attempt count, lock and unlock, with the time as an argument).

## Commands

From the repo root: `pnpm --filter @fastgo/driver <script>`.

| Script              | What it does                                                                                                                   |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `dev`               | Vite dev server on http://127.0.0.1:3010 (the dev-only enrolment screen is on)                                                 |
| `build`             | `vite build` into `dist/` (Turborepo caches `dist/**`). `dist/` is the production and Capacitor folder only                    |
| `check:dist`        | fails if `dist/` holds the dev enrolment screen or the dev offer tool (run after `build`; CI does)                                                   |
| `preview <port>`    | serves `dist/` on that port, for example `pnpm --filter @fastgo/driver preview 3110`                                           |
| `lint`              | ESLint, shared React base of `@fastgo/config` (logical CSS only, no hex colors, hooks and a11y rules)                          |
| `typecheck`, `test` | `tsc --noEmit`, vitest                                                                                                         |
| `test:e2e`          | Playwright: build with `VITE_FG_DEV=1` into `dist-e2e/`, preview on **3110**, phone widths 360 and 412 px, fr and ar, axe-core |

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

- Ports in `lib/data/ports.ts` (`DriverAuthPort`, `DutyPort`, `MissionPort`); the mock adapters in `lib/data/mock/*` are the only ones; `lib/data/index.ts`
  picks the adapter. Screens use `driverAuthPort()`, `dutyPort()` and `missionPort()`, never an adapter.
- Ports return codes, ids, epoch ms and ISO UTC dates. Never display text.
- Mock tables live in localStorage. Anything damaged reads as missing and never throws. A write that fails is an error, never
  "it worked". Fail closed: if the PIN count cannot be stored, nobody signs in. **Limit of a client-only mock:** a missing row is "no row",
  so removing the `fg.driver.mock.pinState` row lifts the PIN lock (and removing `fg.driver.mock.devices` makes the device unknown).
  The client lock is display only: the API adapter must keep the real count and lock on the server (see Open questions).
- **Storage keys (all of them):**

| Key                       | Content                                                                                                                                                                              |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `fg.driver.locale`        | `fr`, `ar` or `en`: the language chosen last (AL22)                                                                                                                                  |
| `fg.driver.deviceId`      | UUID of this device, created on first launch (`crypto.randomUUID`); kept at sign-out                                                                                                 |
| `fg.driver.session`       | `{driverId, deviceId}`. No PIN, no name. Read again against the tables on every use (the device must be enrolled for that driver, and the first name is read from the driver record) |
| `fg.driver.mock.devices`  | `{deviceId: driverId}`: the devices known to the mock "server"                                                                                                                       |
| `fg.driver.mock.pinState` | `{driverId: {failedAttempts, lockedUntil}}`: the PIN count and lock, per driver. No PIN                                                                                              |
| `fg.driver.mock.duty`     | `{driverId: {onDuty, since}}`: per driver (LIV-02)                                                                                                                                   |
| `fg.driver.mock.missions` | `{missionId: mission + driverId}` (LIV-03, LIV-04); a refused row also keeps `refusalReason`. `expiresAt` is a date or `null` (no delay: the offer never expires). The row keeps the delivery name, the answer hides it while the mission is `proposed`. Seeded with the fixtures when the key is absent; `{}` is an empty table (the empty state). Removing the key brings the fixtures back (limit of a client-only mock) |
| _(removed)_ `fg.driver.mock.missionEvents` | No longer written: accept and refuse replay by state, so there is no event id and no event table. An old value in a phone's storage is ignored |

- Fixtures (`lib/data/fixtures/drivers.ts`, fake): Sami (the driver of the mockups) and Amine (a second driver, for the tests that two drivers
  never share a count, a session or a duty state). Their PINs are compared inside the mock only: never shown, stored or logged. **They ship in every build** while the mock is the only adapter (the
  fixture PIN is in the production bundle); the API adapter PR must keep the fixtures out of the bundle.
- Unsourced values (PIN length 4, 5 wrong PINs, 15 minutes lock) are in `packages/domain/src/driver/constants.ts`, marked `unsourced, ask GOFAST`.

## What D0 covers (GH-49 part 1)

- LIV-01: AL01 sign-in on a known device (greeting, PIN boxes, keypad and physical keyboard, wrong-PIN count, lock until a time shown in
  Africa/Tunis, unlock by time), the unknown-device message, the session guard (every screen except AL01, AL22 and not-found; the target is kept
  in `?next=`, same-site paths only), AL22 language (from the profile and from AL01), AL20 profile (first name, language row, sign out; sign-out
  keeps the device id).
- LIV-02: AL03 duty switch (hors service / en service), mock only: **no location, no permission prompt**. Off duty the screen shows the
  mockup's line "Votre position sera alors partagée"; on duty it shows no line about the position, because nothing is shared in D0.
- The Missions tab is AL03 (the duty screen); when on duty it is AL04 since D1. Caisse is a "not available yet" screen
  until D4. There is no Gains tab.

## Dev-only enrolment

The real way a device becomes "known" is not in the cahier (open question below). Until it is, `/:locale/dev` has one button that marks
this device as known for the fake driver Sami. It exists only in `vite dev` and in a build made with `VITE_FG_DEV=1` (the Playwright
build); the condition is inline in `app.tsx` and `app.test.tsx` checks the flag values.

## Open questions (for GOFAST)

1. How is a device enrolled (who enrols it, how is it revoked, how many devices per driver)? The cahier only says "appareil reconnu".
2. PIN length (4 is the mockup), wrong attempts before the lock (5 is a proposal), lock time (15 minutes is a proposal), and how a PIN is
   reset ("Code oublié ? Appelez votre responsable").
3. The manager's phone number: `[TÉLÉPHONE]` is shown on the unknown-device screen.
4. The app name of the store listing (`GOFAST Livreur` is a working name).
5. Is an automatic sign-out after a time wanted?
6. AL22 says "Les écrans de mission et les messages de GOFAST utiliseront cette langue" (the mockup's text). In D0 the choice is only in
   localStorage: no server sees it, so no message is sent in that language yet. Which API field carries the driver's language?

## For the API adapter PR

- The PIN count and the lock must live on the server. The client lock (`pinState` in localStorage) is display only: clearing it lifts the
  mock lock, and a real client could do the same.
- The fixtures (Sami, Amine and their PINs) must not be in the production bundle once the mock is no longer the only adapter.
- The dev-only enrolment screen is kept out of production bundles by the inline flag condition in `app.tsx`; `pnpm --filter @fastgo/driver check:dist` fails a
  bundle that holds it (CI runs it after the build). The e2e build goes to `dist-e2e/`, never to `dist/` (the Capacitor `webDir`).

## What D1 covers (GH-49 part 2: LIV-03, LIV-04)

- Domain (`packages/domain/src/driver`): `MISSION_ACCEPT_DELAY_S` (120, from the AL05 timer), `REFUSAL_REASON_MIN_LENGTH` and `MAX_LENGTH`
  (3 and 200): all unsourced, `unsourced, ask GOFAST`. `cleanRefusalReason` trims and counts characters. Mission states and guards are
  `MissionStatus`, `MISSION_NEXT` and `checkMissionMove` (origin `public`); the cahier's "proposée" is `proposed`.
- `MissionPort` (`lib/data/ports.ts`): `list`, `offers`, `accept(missionId)`, `refuse(missionId, reason)`, `expireDue(now)` (mock only). The mock answers
  like the driver contract (`mission-accept.yaml`, `mission-refuse.yaml`, `missions.yaml`): **replay by state, no event id**. A mission already
  `accepted` by this driver answers ok again and writes nothing (even after `expires_at`, even off duty); the same for `refused` and refuse. Otherwise
  the refusals, in order: `expired` (status `expired`, or a set `expires_at` has passed), `notOffered` (any other state than `proposed`), then
  `offDuty` (accept only); `invalidReason` and `notFound` (unknown id, another driver's mission, nobody signed in); `unavailable` (storage refused,
  nothing changed). Refuse answers `{id, status: "refused"}` only (`MissionRefused`). A refused move writes nothing. `list` holds live missions only
  (`proposed` not expired, `accepted`, `arrived`); `offers` is its `proposed` ones, empty off duty. `MissionStop.name` is `null` on the `delivery` stop
  while the mission is `proposed` (the alert shows no recipient name); the name comes from `accepted`. `expiresAt` is `string | null`: null means no
  delay is set, the offer never expires (no countdown, no expiry view).
- Sign-in: a wrong PIN answers `wrong` with no count of attempts left (the server still counts and locks, the screen shows "Code incorrect." and then the
  lock). `lib/platform.ts` `signInTransport()` is `bearer` in the Android app (`Capacitor.isNativePlatform()`) and `cookie` in the iPhone PWA and the
  browser. Nothing calls it yet; the API adapter sends it as `transport` and keeps a bearer `session_token` only in the Android Keystore (never
  localStorage), see the comment on `signIn` in `ports.ts`.
- Which state is where (RV-14, `lib/missions.ts`): `proposed` is the alert, `accepted` and `arrived` are the list ("En cours" is the first,
  an `arrived` mission first, then by offer time; the others are "Ensuite (n)"), `refused`, `expired` and `finished` are not listed by the port at all.
- AL04 (`components/missions-list.tsx`, `screens/home.tsx`): header "En service", the "En cours" card (name, street and délégation, note,
  cash with the shared money helper, window "Avant 13 h 00" with the shared date helper), "Ensuite (n)", an empty state. "Itinéraire" links:
  Google Maps `https://www.google.com/maps/dir/?api=1&destination=<lat>,<lng>` and Waze `https://waze.com/ul?ll=<lat>,<lng>&navigate=yes`
  (`lib/navigation.ts`), `target="_blank" rel="noopener noreferrer"`, coordinates only (no name, phone or address text). No coordinates: no
  button and a line says so. Off duty it is AL03 as in D0. Left out on purpose: "Pause", "Position partagée", "9 courses aujourd'hui", distances, "Gain",
  the chevrons (no mission detail screen before D2), "Dernière synchronisation" (D5).
- AL05 (`components/offer-alert.tsx`): `MissionsProvider` (`components/missions-provider.tsx`) holds the duty state, the missions and the offers
  and reads the port again every 5 s, on focus, when the tab shows again and when another tab writes the storage. An offer opens a full-screen
  `<dialog role="alertdialog">` (modal: the page behind is inert, the focus stays inside; Escape does nothing): offer, tracking code, pickup and
  delivery, parcels, cash, proof level, a countdown to the server's `expires_at` (`lib/countdown.ts`; no countdown and no progress bar when it is null), Accepter, Refuser. Refuser opens the reason
  step (required text, counter, Envoyer, Retour). One alert at a time, oldest first. At 0 it says "Mission expirée" and OK closes it. Going off duty,
  or the port no longer listing the offer, closes it without accepting (RV-33). A double click sends one request (in-flight guard).
- Sound (`lib/alert-sound.ts`): a repeating Web Audio tone (no file) and `navigator.vibrate`, started when the alert opens, stopped on accept,
  refuse step, expiry or close. It never throws without `AudioContext` or `vibrate`. A browser that blocks audio until a tap: the alert shows a
  line "Le son est désactivé" and the button "Activer le son" (AL03 and AL04) unlocks audio for the session.
- Dev screen: the buttons "Envoyer une nouvelle offre" (`expires_at = now + accept delay`) and "Envoyer une offre sans délai" (`expires_at: null`) create a `proposed`
  mission for the signed-in driver; while off duty they create nothing and say so. The tool is `lib/data/mock/dev-offers.ts` (`createDevOfferTool`), built from the gated dev screen only and
  not from the production mock port; it carries its own marker (`fg-driver-dev-offer-tool`), and `check:dist` fails if the bundle holds that marker or the
  dev screen's. The e2e sends it from a second tab.
- Server time (S2): every port answer carries `serverNow` (ISO). `lib/server-clock.ts` keeps the offset (server minus phone) of the last answer; the
  countdown, the expiry view and the provider's `expireDue` use `now() + offset`, so a phone clock that is 40 s off does not change when an offer ends.
- An offer closed because the driver went off duty (or the port stopped listing it) is not remembered: if the driver is on duty again before it expires,
  it is offered again. Only an answered offer, or one whose expiry view was read, is not shown again.
- E2E port: 3110 in CI; a local run can set `DRIVER_E2E_PORT` (for example 3112).

## Open questions added by D1 (for GOFAST)

7. The list of refusal reasons ("refus motivé"): D1 asks for a free text of 3 to 200 characters (both unsourced). A fixed list would be a catalogue.
8. The accept delay (120 s is the AL05 mockup) and what happens to an expired offer (re-offered to another driver? the cahier does not say).
9. Can a driver refuse while off duty? D1 allows the refusal and refuses only the acceptance.
10. What is "En cours" when two missions are accepted: D1 shows an `arrived` mission first, then the oldest offer. Is there a route order set by dispatch?
11. Offer sound and vibration: no spec; D1 uses a short repeating tone.
12. The proof level shown on the alert is the order's `proof_level` of the cahier (three levels), not the three words "code, signature, photo" of the plan.
13. Answered by the contract: every driver route answers the standard `Date` header (failures included) and `GET /v1/missions` carries `server_time`.
    The API adapter feeds `serverNow` from them; the countdown keeps reading the server clock.

## What comes next

D2 pickup and scan, D3 proof and location, D4 cash, D5 offline queue, service worker, manifest and the Capacitor android project.

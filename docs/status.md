# GOFAST launch status

Snapshot of 16 Dec 2026 (morning), from GitHub: merged PRs up to #310, open issues and PRs. Earlier snapshots: 20 Nov, 9 Dec (PRs up to #174), 10 Dec (loss of contact with GOFAST). Update this file when a PR merges or a blocker clears.

## Team

| Who | Owns |
|---|---|
| Helmi (@Helmi-Megdiche) | Web, driver app, e2e and tests, infrastructure. Decides and merges |
| Ala (@AlaaSalem12) | API (from 16 Nov, handover in #94), back-office, finance, API tests (rights matrix, load, TTN outage). Away from 15 Dec to about 22 Dec: Helmi's OK stands in for Ala's approval until then |
| Moataz | Has left the project (#72). CODEOWNERS now lists two people |

## Done since 8 Nov

| Area | Merged PRs |
|---|---|
| Web: client space | #65 client orders, cancel and fees. #66 invoices and claims. #74 profile, addresses, e-mail, close account (ESP-02). #73 driver application form (FE-05) |
| Web: API client and sign-in | #95 typed API client and data-layer adapters, no screen switched. #98 sign-in, sign-up, phone code and reset on the API adapter, behind the `auth` flag. #100 order draft v2. #121 client orders, cancel and tracking on the API adapter, behind the `orders` flag. #142 (#137) W16 confirmation reads through the orders port. #144 (#143) CMD-07: a 401 locks the order draft to its account for 30 min. #126 (20-d) profile on the API behind the `account` flag. #133 (20-e) address book and saved recipients on the API. #138 (#125) the order flow asks the account on the API, not the mock. #148 (#141) W16 follow-up. #150 (#149) C01 home on the API. #154 (#151) cancel option and fee from the API. #165 (#158) order funnel on the API (services, zone check, quote, order). #167 (#164) public pages read the API catalog. #169 (#159) fixes from the local API run. #172 (#160) C09 closes the account through `DELETE /v1/me` |
| Web: UI and brand | #64 GOFAST name instead of FastGo. #93 visible focus on the file-attach control |
| Domain (`@fastgo/domain`) | #84 pure rules. #87 parcel count, per-parcel weight and packaging. #89 order, parcel and mission states as pure guards |
| API | #85 contract (`openapi.yaml`, `packages/contract`). #88 NestJS skeleton (api, ws, worker). #90 database layer: roles, RLS, orders, parcels, missions. #97 sessions, sign-up, sign-in, phone checks, reset, and #104 code attempts (#9 closed 19 Nov). #101 zones, services and price quote, with the two RLS fixes of migration 0004 (#10 and #96 done). #110 create, list and read orders, public tracking, tracking SMS (4b-2a). #116 cancel, confirm and automatic confirmation (4b-2b). #119 database pool errors and close() timeout. #124 graceful shutdown of api, ws and worker. #128 staff sign-in with TOTP (25a). #130 dev script with tsup. #131 address book and saved recipients routes (#122). #147 order reads (120a). #153 close account (R105, #23) |
| Back-office | #136 skeleton, `apps/backoffice` (25b, #25 closed) |
| E2E and CI | #67 GitHub Actions on every PR. #77 e2e under 7 minutes, 3 shards. #81 three racing e2e checks fixed. #91 abuse.spec waits for hydration. #86 skip e2e on `main` when the same tree passed on its PR. #103 e2e flakes under load. #115 narrower change filters. #129 toggle tests use `click()`. #156 Chromium install retry. #173 and #174 (#171) flaky e2e: `?next=` and two-tab order on the mock |
| Infra | #68 server base setup and database setup script. #105 laptop compose stack. #108 Docker images and hardened containers. #111 Caddy, staging override, offboard.sh. #113 deploy job (GHCR, by digest, rollback). #135 sshd test mirror and retries. #168 (#157) README: run the web against the real API on a laptop. #170 (#162) `PUBLIC_WEB_URL`, report-only CSP and security headers |
| Docs and repo | #70 status snapshot of 8 Nov. #71 CI rule, test matrix, status and servers in CLAUDE.md. #72 owners are two people. #59 CODEOWNERS. #60 GOFAST answers of 6 Nov. #99 and #102 status snapshots. #107 and #109 REVIEW.md rules. #69 recette matrix (`docs/spec/recette.md`). #146 (#145) prettier drift, RV-34/RV-35 renumbered |

## Done from 14 to 16 Dec

| Area | Merged PRs |
|---|---|
| Client space and public site | #247 claims on the API. #248 contact form on `POST /v1/contact-requests`. #256 Google sign-in, API and web, with light-account takeover (ESP-09, T07, migration 0042; replaces #238). #261 light account (CMD-03). #262 Origin and JSON checks on every route that opens a session. #263 busy 409. #305, #306 `eta_at` on tracking and the late filter (SUI-01, migration 0051) |
| Back-office | #232 orders list and detail. #251 confirm and cancel. #252 dispatch screen. #253 incidents, failed pickups. #260 drivers list and profile. #288 dashboard A01 (API #277). #299 cash handover screen A22. #302 incidents, failed deliveries tab (T18) |
| API: orders and dispatch | #226 dispatch and incidents (26a). #228, #267, #268, #274 contract slices. #271 staff order reads and customer lookup. #280 phone order by staff (BO-04). #291 assignments with R301, R302, R304 and phone assign (T14, migration 0044). #294 positions, dispatch queue and dispatch drivers (R305, migration 0046). #297 offer timeout, next driver and alert after 3 refusals (R303, migration 0048). BO-04 DR06 edit an order before pickup with a new price (`editOrder`, PATCH /v1/orders/{id}, migration 0059): API done, back-office screen not built; provisional: editable states received and confirmed (pickup_failed is rescheduled first), `missionOpen` while a pickup mission is open |
| API: driver and missions | #219 driver sign-in. #254 duty (DA2). #255 missions (DA3). #266 test driver script `driver:sim` (staging only). #269, #286 mission events contract; #270 the events route refuses a type until it is built. #216 ClamAV in the compose stack, #282 mission photos scanned with it. #285 `pickedUp` and `pickupFailed`. #292 delivery leg, delivery codes, offline check (T15, T16 server side, migration 0047). #300 `deliveryFailed` and `GET /v1/parcels?status=` (migration 0049). #303, #304 photo and signature proofs, R403 and R404 alerts (T17, migration 0050). #309, #310 recipient link with the delivery code: contract, API, SMS link and page (SUI-02, R406, T11). The delivery code reaches the recipient only through this link (Helmi, 16 Dec). #326 and the SUI-03 PR: the recipient changes the language, corrects the landmark, shares a position for the driver and picks a new window after a failure; dispatch sees it and the sender gets an SMS (T12, T50, migration 0057). LIVE3 (#341 contract, then the code PR, migration 0061): each change of a driver's mission is pushed to that driver on `/v1/live` (`driver.mission`) and the app reads its offers at once; `callOnly` now means the phone was not on the live channel within the presence window (provisional, #295 item 1). The driver app shows the shared position (time and a Google Maps / Waze route to it) and the corrected landmark on the delivery stop (APPRP). Left: R503 return after 24 h without an answer, SUI-04 notices |
| API: recipient SMS (SUI-04) | On branch `sui04-code`, not merged: three recipient SMS (driver departure, failed delivery with a fresh link, delivered; fr, ar, en, language read at send time) written by a trigger on `core.status_events`, and the R503 return of a failed parcel with no answer after 24 h (worker pass, system actor; migration 0058). Arabic strings wait for review (`AR-REVIEW.md`). Real SMS provider still open |
| API: cash | #220 COD. #257 cash contract and domain. #281 cash sessions (FIN-06, R304, R701 to R705, migration 0035). #301 ceiling warning (R701, T45 partial). #308 cash recorded when a mission finishes (migration 0052) |
| Driver app | A3: the app sends positions on duty (LIV-02, R305, T13 app side on the mock and recorded answers; native locked-screen source and real phones left). #249 sign-in on the API (A1). #276 duty and missions (A2). #307 pickup, scan and pickup failed (D2, T21 on the mock and recorded API answers) |
| Domain | #287 R402 offline code fingerprint |
| Infra and proofs | #236 staging guard and backups with a restore test (T57 script). #246 WAF, Caddy with Coraza and OWASP CRS (T58 script). #250 deploy ships the Caddy image. #264 T59 script. All wait for the staging server |
| Tests and CI | #217 api-mode fakes checked against the contract. #273 rights matrix DR/EX as data (#54, T29). #278, #279 flaky tests. #284 main fixed after #261 and #262 |
| Docs and repo | #233 the rules missing from the extract added to `docs/spec/regles.md`. #243 CODEOWNERS. #244 review flow (draft PR at first push, Verdict line, fresh reviewers, migration-number test, `waiting-list.sh`). A checks-only ruleset protects `main` since 16 Dec (six required checks, no approval rule until Ala is back) |

## In progress

| Issue | What | Who | Left to do |
|---|---|---|---|
| #49, #50 | Driver app: delivery with proof (D3: code, photo, failure with photo) | Claude session (Helmi reviews) | Draft PR #311. Then positions from the app (A3) and the checks on real phones: label scan, camera and photo permissions, photo capture |
| MER1 (PRO-01, R104, T36) | Merchant contracts, API: `core.contracts` (migration 0068), routes `listContracts`, `createContract`, `approveContract` (`apps/api/src/merchants`), and `createOrder` on account allowed for a member of a company with an approved contract (web and phone order). Code PR after the contract PR #359 | Claude session | Review and merge. Provisional: the contract definers belong to `fastgo_invoice_writer` (no new role to create on the servers); the preparer may approve. Screens (merchant space, back-office) not built |
| MER6 (PRO-01, PRO-03, EX12) | Merchant team and pickup points, API (migration 0076): `/v1/me/team` and `/v1/me/pickup-points` (`apps/api/src/merchants/team.*`). Roles `admin` and `user`; a removed member keeps the row (`removed_at`). After the contract PR #373 | Claude session | Review and merge. Provisional: invite makes an account with no password (the person uses the reset flow); inviting the phone of a person removed from the same company brings them back; 20 invites per company per rolling hour; the only admin cannot close their account while other members remain (409 `lastAdmin`); removing an invite that was never used erases the identity (R105). Screens P06 and P07 are in the same PR |
| MER7 (PRO-02, PRO-04, PRO-05, T08, T28) | Merchant space screens on the real API: home, import with its report, COD payouts with CSV and PDF statement, balance, monthly statements. API: `GET /v1/me/merchant-dashboard` (migration 0079), `GET /v1/cod-payouts/{id}/pdf`. After the contract PR #389 | Claude session | Review and merge. Provisional: the meaning of the home figures is in the contract text; the monthly statement is the monthly invoice; every member reads COD and statements. Not built: fixing an import line on the page, the merchant order list, a merchant pickup-slot choice from real slots. New Arabic needs a native review |
| MER5 (PRO-02, T08, EX08) | Order import, API: `createOrderImport` and `getOrderImport` (`apps/api/src/merchants/import`, CSV and xlsx, dependency `fflate`), reports in `core.order_imports` (migration 0073); every line goes through the code of `createQuote` and `createOrder` | Claude session | Review and merge after the contract. Screens P02, P03 and the 10 MB upload limit: MER7 |
| MER3 (PRO-05, R211, T41) | Credit stop, API: `GET /v1/credit-balance`, `core.credit_balance` and `core.account_credit_check` (migration 0074); order on account (web, phone, import) refused for a late monthly invoice or above the contract's limit | Claude session | Review and merge after the contract. Provisional: what counts in the balance (open orders, unbilled draft lines, unpaid monthly invoices); late from the day after `due_on`. A staff edit is checked for the increase only (#379, migration 0078). Screens: MER7 |
| MER8 (PRO-06, P09) | Parcel labels. Screen P09 `/pro/etiquettes` (`apps/web`, choose up to 50 orders, open the PDF). API: `GET /v1/parcel-labels` (`apps/api/src/merchants/labels`), one A6 page per parcel still to collect (recipient, masked phone, address, Code 128 barcode; no amount), fr / ar / en, for the merchant's own company; no migration. The PDF text is shared with the invoices (`apps/api/src/pdf`). PROVISIONAL: 50 orders per call. Left: thermal format is L2; Arabic to review; printing to check on a real iPhone PWA | Claude session | Review |
| #51 | Driver app: cash entry, receipt, offline queue (LIV-08 to LIV-10) | Helmi | Not started. T27 and T45 stay partial until it lands. It must pass the driver-entered amount inside the mission finish (#308) |
| #230 | Mission events and proofs (P1c) | Helmi | API slices 1 to 5 merged (#282, #285, #292, #300, #303, #304). Left: a COD parcel without a code needs the agent-by-phone validation (back-office, not built); the staff alerts (`missionRefusals`, `proofFar`, `driverAlertsRepeated`, `ceilingWarn`) have no back-office reader yet. Provisional: R401 limit 5, acceptance = departure, `proof_distance_alert_m` 500, `driver_alerts_escalate_count` 3, `driver_alerts_window_hours` 168 |
| #205 | Driver API: sign-in, duty, missions | Helmi | DA1 to DA3 merged (#219, #254, #255). R304 is checked when dispatch assigns or re-offers a cash pickup (#291, #297), with real session data since #308; the driver's accept route does not check it again |
| #293, #296 | Follow-ups of positions and of the offer worker | Helmi | Issues #295 and #298 (review should-fix items). `GET /v1/drivers` and `GET /v1/zones` are in the contract and not built. Offer countdown in the driver app not built |
| #234 | Cash sessions (FIN-06, R304, R701 to R705) | Helmi | C1 to C4 merged (#257, #281, #299), warning #301, cash at finish #308. Left: the driver screens (#51), the ceiling override route. Provisional: warning at 80 %, late handover cut-off 18:00 the next day |
| INV5 | Back-office invoice screens (FIN-04, FIN-05, FIN-07): A19 Factures (chips Toutes, Non réglées, Réglées, Avoirs; exact number filter), A20 Fiche facture (lines, totals with `[TVA]` and `[TIMBRE]`, El Fatoora, credit-note steps by role with CC1, payments for the accountant), A21 Règlements (list, Mode filter, side form, proof upload, cancel with a reason) | Claude session (Helmi reviews) | API: `GET /v1/credit-notes` (list, filters, cursor), `POST` and `GET /v1/payments/{id}/proof` (migration 0071, scan, object store). Screens A19 Factures, A20 Fiche facture, A21 Règlements, with the proof upload and download. Left out of L1 because the API has no data for it: customer name in the list, KPI tiles, Exporter, monthly invoices (FIN-02), Échéance and El Fatoora columns, reminders. T24, T26 and CC1 are Covered with the e2e names in `recette.md` |
| INV1 | Invoices on the API (FIN-01, R601 to R603): `GET /v1/invoices` and `/{id}` | Claude session (Helmi reviews) | PR #348: migration 0063 (a deferred trigger makes the invoice in the commit that ends the order, numbers FAC-AAAA-NNNNNNN without gap per Tunis year), routes, T22, T19, DR25, EX09. VAT and stamp stay null until the accountant answers. Left: monthly invoice for account customers (FIN-02), payments (INV3), the back-office screens, the invoice PDF and El Fatoora |
| INV2 | Credit notes on the API (FIN-04, R602 R603 R803): `POST /v1/credit-notes` (customer service), `/{id}/approve` (operations), `/{id}/issue` (accountant) | Claude session (Helmi reviews) | Migration 0065 (table, guard, three definers, AV-AAAA-NNNNNNN from the invoice counter), T24, CC1, DR22 to DR24. The invoice is never changed; folding issued credit notes into `due_millimes` is INV3. VAT and stamp not split. Left: back-office screens, PDF |
| INV3 | Offline payments on the API (FIN-05, R608, R605, DR26): `POST /v1/payments`, `GET /v1/payments`, `POST /v1/payments/{id}/cancel` | Claude session (Helmi reviews) | Contract merged (#352). Code: migration 0067 (payments table, append-only except the cancel columns; `gestion.invoice_settle` sets the status and the amount due; the freight a driver collected in cash becomes a `cashSession` payment at collection, #349 item 4; `core.return_balance` and `core.amount_due` read the invoices, a payment goes to the freight first then to the return fees, PROVISIONAL), T26, DR26, T25 (partial). Left: credit notes (INV2) in the settle, a writer of return charges (#349 item 1) |
| INV4 | Return and refusal billing on the API (R501, R504, R605 to R608, T25, T44, #349 items 1 and 3, #358 item 1): `POST /v1/parcels/{id}/hand-back`, `POST /v1/refunds` | Claude session (Helmi reviews) | Contract merged (#360). Code (branch `api/INV4-return-billing`): migration 0069 (`core.hand_back_parcel` writes the return charge, fault `none` only, before the order ends so the invoice gets its returnFee line; the fee is snapshotted on the order at creation; charges for company orders; `gestion.refunds`, append-only, counted by `gestion.invoice_settle`). PROVISIONAL: a credit note goes to the freight first, like a payment; a fee of 0 charges nothing; orders paid on account get no per-order invoice. Left: the web and back-office screens, the monthly invoice (FIN-02), the Arabic wording of the new refusals |
| INV6 | Accountant export on the API (FIN-09, DR26): `GET /v1/accounting-export?kind=invoices\|creditNotes\|payments\|refunds&from&to` | Claude session (Helmi reviews) | Contract #364. Code: one RFC 4180 CSV per kind and Tunis-day period (BOM, CRLF, formula guard), millimes, VAT and stamp copied (empty while null), issued credit notes only, a canceled payment also in the file of its cancel day; accountant only; no migration (reads under the RLS). PROVISIONAL: generic CSV with English column names (the cahier names no software and no chart of accounts, A24), period at most 366 days. Left: the download button in the back office (A24 Comptabilité page), the format of the expert-comptable's software |
| INV7 | Invoice, receipt and credit-note PDFs on the API (ESP-05): `GET /v1/invoices/{id}/pdf`, `/{id}/receipt`, `/v1/credit-notes/{id}/pdf` | Claude session (Helmi reviews) | Contract #366. Code: migration 0070 (read policies only: a customer reads the payments and issued credit notes of their own invoice; the receipt is for the customer and the accountant), PDFs made on each call in fr, ar and en, nothing stored; seller mentions, VAT and stamp are placeholders. Left: the download buttons on the client pages, GOFAST's legal mentions, native review of the Arabic, the back-office PDF button |
| INV9 | Back-office download buttons (ESP-05, FIN-09, DR25, DR26): invoice PDF on A20 and A19 rows, PDF of issued credit notes, receipt on A20 payments and A21 rows (accountant only), A24 Comptabilité with the accountant export (period picker, four CSVs, 366-day cap checked before the call) | Claude session (Helmi reviews) | Back office only, no API change. e2e `apps/backoffice/e2e/invoices.spec.ts` (ESP-05) and `accounting.spec.ts` (FIN-09). PROVISIONAL: the A24 journal, grand livre and balance stay L2 (GES-05); A19's "Exporter" list button not built; PDF links are plain downloads, so an API refusal downloads the error body. Left from INV6: cap into provisional.ts, two tests, contract wording |
| #26 | Back-office: dashboard, orders, dispatch, incidents | Helmi | Screens merged (see above). A04 phone order (BO-04, DR04) built on the real routes (existing customer accounts only, staff-created customers are phase 2; pickup windows are a provisional copy of the web's example windows; saved addresses and unpaid balance of the mockup are not in the API answer, so not shown); not merged yet. Left: edit before pickup (BO-04), full BO-08 and BO-09 (T43), BO-02 map, BO-10, BO-12 (#275), the view of the staff alerts |
| #235 | H1 hardening proofs on staging (T57 to T61) | Helmi | Scripts for T57, T58 and T59 merged and never run on a real server. Left: VPN with a logged SSH path (T60), ZAP per role, k6. All wait for the staging server; make the `gofast-caddy` package private on GHCR after its first push |
| #183 | Full-stack smoke job (CI `e2e-smoke`) | Helmi | Smoke job on `main` since 12 Dec (#209); api-mode fakes checked against the contract (#217). Not a required check yet (Helmi decides after about a week green). Rows: T01, T06, T10, T37 |
| FE-08 | City and offer pages (`/zones/<city>`, `/services/<offer>`) | Claude session (Helmi reviews) | Built, branch not merged: four city pages (Tunis, Ariana, Ben Arous, Manouba) and three offer pages (express, standard, programmee) in fr, ar, en, in the sitemap with hreflang, with Service and BreadcrumbList JSON-LD (no price, address, phone or hours). Texts restate the site's own; prices and cut-off times come from the catalog with the `[PRIX]` fallback. Open: Arabic keys wait on the native-speaker review (`AR-REVIEW.md`) |
| FE-09 | Audience measurement after consent (Matomo self-hosted) | Claude session (Helmi reviews) | Built, branch not merged: cookie banner, consent store, page views and order funnel events, behind `NEXT_PUBLIC_ANALYTICS=matomo` (repo variable `ANALYTICS`, empty = off); opt-in `infra/compose/compose.analytics.yaml` and Caddy routes. **Matomo is not deployed and staging is pending** (needs the host, #14). Open: raw-data retention [À FIXER], digests of the Matomo images pulled from Docker Hub, WAF check on `/stats/matomo.php`, consent validity of 6 months and cookieless mode are provisional team values. `fonctionnalites.md` line 5 says FE-09 moved to L2 on 4 Nov while its table says L1; built on Helmi's order |
| #20, #125 | Web on the real API | Helmi | Issue open. Left: the return balance read in the order flow, which waits for an API route (#125) |
| #22, #120 | Orders, states, public tracking, cancel; read gaps | Ala | 120a merged (#147). 120b open |
| #214 | `terms_accepted_at` for the phone sign-up | Ala | New branch needed, migration number above the highest on main |
| #75 | `packages/domain` | Helmi | PR 3 (from the 20 Nov snapshot) |
| #62 | Driver application, documents | Helmi | Review of the document storage part (from the 20 Nov snapshot) |
| #94 | Handover of `apps/api` to Ala | Ala | Open |

## Waiting for a decision

| Item | Waiting for | Who |
|---|---|---|
| #163 map pin (OpenStreetMap) | OK on the proposal on the issue (self-hosted Protomaps + MapLibre) | Helmi |
| #166 home hero | Design choice | Helmi |
| #14, #15 staging and deploy to staging | Host order, then `infra/servers/setup.sh`. Temporary host abroad, fake data only | Helmi |
| Real phone tests (G2) | 3 Android phones and an iPhone (GOFAST cannot lend them now: the team finds them) | Helmi |
| Approval rule on `main` | The ruleset requires the six checks since 16 Dec. Add the approval rule when Ala is back | Helmi |
| SMS provider for staging | The recipient link and the tracking link travel by SMS; the sender is a fake until a provider is chosen | Helmi |
| #245 risk tiers, approval slots, leave cover | Ala's answer | Ala |
| Arabic review | Native review of the new keys in `packages/i18n/AR-REVIEW.md` | Helmi |

## No contact with GOFAST (10 Dec 2026)

GOFAST cannot be reached, with no date of return (Helmi). The team builds as if no answer will come.

- **Business values:** every provisional value (fees, delays, reason lists, account rules) is a team decision by Helmi, editable by an administrator, and marked "team decision, provisional" in code and docs. The list is in #189. GOFAST's answers of 6 and 17 Nov (`docs/spec/reponses-gofast.md`) still hold.
- **A feature with no known price stays hidden** (the "Programmée" offer, the fragile option) until an administrator sets a price. No `[PRIX]` placeholder in production.

### Go-live blockers (only GOFAST can settle them)

The platform is built and tested on fake data. It does not go to production while any of these is open.

| Blocker | Why the team cannot decide it | What stays blocked |
|---|---|---|
| INPDP declaration and authorisation to transfer data abroad (GOFAST committed to it on 19 Nov) | Only the data controller can file it | Any real customer data on the servers |
| TTC or HT, VAT rate, stamp duty (R204), written answer of the accountant | Tax obligation of the company | HT, VAT and stamp lines of quotes and invoices; real invoices |
| Electronic invoicing: TTN / El Fatoora, TunTrust or DigiGo certificate, ANCE, who files | Filed in the company's name | Real invoices, G2 and G3 |
| Retention periods (D9), claims included, and what delivered orders must keep after an account closes | Legal obligation | Data purge, erasure details at account close |
| Legal details: registered address, tax number, phone, contact e-mail | Company data | Invoices, legal notices, footer |
| Production `.tn` domain, Google Play account, production server and backup accounts, data processing contract | Held in the company's name | Production servers, Android driver app publication |
| Production Google OAuth client (GH-212), created under GOFAST's own Google account; staging uses a team client (Helmi) | Held in the company's name; `GOOGLE_CLIENT_ID` is config | Google sign-in in production |
| SMS provider and registered sender name | Sender registration needs company papers | Real SMS |
| Logo (SVG) and official colours | Company brand | Final look (provisional icons since #178) |
| Written agreement on dropping the external penetration test | Signed change to the cahier | Change note, acceptance |

## Next actions

| # | Who | Action |
|---|---|---|
| 1 | Helmi | Order the staging host, then run `infra/servers/setup.sh`. It blocks every hardening proof (#235) |
| 2 | Helmi | Merge #311 (driver app delivery proof) when green with a final, then one session on real phones for the driver app. Recipient notices and `/v1/live` (SUI-03, SUI-04) come after |
| 3 | Helmi | Driver app: positions (A3), then cash, receipt and offline queue (#51). **Driver app, known gap:** the fixture drivers and their PINs must not ship in a production bundle (the mock is not tree-shaken, `usesApi()` is a runtime parse); check it before any real build (`apps/driver/CLAUDE.md`) |
| 4 | Helmi | One cleanup PR for the review follow-ups: #295, #298, #283 and the minor items noted in the merged PRs |
| 5 | Helmi | Acceptance run and the 15 Jan report (freeze Fri 8 Jan). The report lists every open row and never claims all of L1 |
| 6 | Helmi | Decide #163 and #166 |
| 7 | Ala | On return: #120b, #214, #245; balance and e-mail routes (#125) |
| 8 | Helmi, Ala | Build on the team decisions; nothing waits on GOFAST (#189) |
| 9 | Helmi, Ala | Back-review before Fri 8 Jan 2027: up to 12 merged PRs on high-risk paths (money, rights, sign-in, personal data, states, contract, grants, migrations) with no fresh verdict, found with `bash .github/scripts/waiting-list.sh --audit <days>`. Money and rights first, one fresh review each. Only a Blocking finding reaches a human, and it blocks go-live |
| 10 | Helmi, Ala | Before go-live: compare a fresh database with one upgraded from the previous main, as the real separate DB users (schema, grants, RLS). Write the result here |

## Before launch

| Item | Why | Who |
|---|---|---|
| Pricing limit `PRICING_LIMIT_PER_MINUTE` (120 per minute, PROVISIONAL, #161) | Signed-in callers are counted by account, but guests behind one mobile carrier IP are still counted together: raise the value (or measure it on staging) before launch | Ala |

## Rule kept

Nobody sets `NEXT_PUBLIC_API_DOMAINS=auth` for real use until `account` is switched too. With `account` on, the profile is on the API and every screen without an API route is hidden and says so (table in `apps/web/CLAUDE.md`). Still to move before `auth` goes live: the return balance read in the order flow, which waits for an API route (#125).

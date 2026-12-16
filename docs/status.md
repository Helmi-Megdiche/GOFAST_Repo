# GOFAST launch status

Snapshot of 20 Nov 2026 (week S2), updated on 9 Dec 2026 with the PRs merged up to #174, and on 10 Dec 2026 for the loss of contact with GOFAST. Source: GitHub (merged PRs, open issues and PRs). Update this file when a PR merges or a blocker clears.

## Team

| Who | Owns |
|---|---|
| Helmi (@Helmi-Megdiche) | Web, driver app, e2e and tests, infrastructure. Decides and merges |
| Ala (@AlaaSalem12) | API (from 16 Nov, handover in #94), back-office, finance, API tests (rights matrix, load, TTN outage) |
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

## In progress

| Issue | What | Who | Left to do |
|---|---|---|---|
| #20 | Web on the real API | Helmi | Issue open. 20-d (#126), 20-e (#133), the order flow (#138, #165) and close account (#172) are merged |
| #33 | Client space and public pages on the real API | Helmi | The rest waits on Ala's routes |
| #22, #120 | Orders, states, public tracking, cancel; read gaps | Ala | 120a merged (#147). 120b open |
| #26 | Dispatch and incidents (26a: declare, validate, retry, return, assign, unassign, reschedule; 0028) | Ala | 26a PR open (supervisor final 14 Dec). Picked up, delivered and failed are driver moves: #49/#50. 26b and 26c (back-office screens) next |
| #140 | API and contract return the pickup window | Ala | Open |
| #152, #161 | Cancel amount check; findings from the local API run (#157) | Ala | Open |
| #125 | Order flow reads | Ala | Phone check moved (#138). Balance and e-mail routes wait for the API |
| #75 | `packages/domain` | Helmi | PR 3 (from the 20 Nov snapshot) |
| #62 | Driver application, documents | Helmi | Review of the document storage part (from the 20 Nov snapshot) |
| #94 | Handover of `apps/api` to Ala | Ala | Open |
| #230 | Driver events: mission photos (slice 1), `pickedUp` and `pickupFailed` (slice 2, migration 0037, LIV-04, R502) | Ala | Slice 2 in review (PR #285, round 1 fixes: parcels updated before the mission closes, delivery-once and reassign tests, answer order moved to the contract). Rows T18, T20. Slice 3 built on `claude/project-thread-397ekd` (migration 0047, PR #292): delivery leg acceptance (departure), delivery codes (no SMS, Helmi 16 Dec: kept sealed for the recipient link), `offline_check`, `POST /v1/parcels/{id}/proofs` by code (rows T15, T16, server side). Slice 4 (migration 0048): `deliveryFailed` on the events route (LIV-06, R501, R502, T18) and `GET /v1/parcels?status=` (DR09, BO-09), API only; no new alert for the last try (R501 return proposed = `retryParcel` 422 `attemptsExhausted` and `attempts` in the queue). Left: photo proofs (D8 gap), the cash record at the mission finish, R403 distance (no value), R304 and the depot route (no data yet), provisional: R401 limit 5 (Helmi), acceptance = departure |
| #230 | P1c slice 5 (LIV-07, R401, R403, R404, migration 0050): photo and signature proofs on `POST /v1/parcels/{id}/proofs`, R403 distance alert (proof far from the address passes and raises one alert), R404 escalation (third alert for a driver raises one alert to operations) | Ala | API only, branch `api/s5-proofs`. Row T17 (T15 updated). Settings `proof_distance_alert_m` 500, `driver_alerts_escalate_count` 3, `driver_alerts_window_hours` 168: all PROVISIONAL, GOFAST to confirm. Left: the COD level without a code (agent-by-phone validation), the driver app, the back-office view of the alerts |
| #205 | Driver API: DA2 duty (0027), DA3 missions (0033, LIV-03, LIV-04) | Ala | Under review. **Known gap (N7):** the cash ceiling R304 is NOT checked when a driver accepts a mission: there is no cash module yet. Do not mark LIV-03 done against R304 until it exists |
| #183 | Full-stack smoke job (CI `e2e-smoke`): the website against the real API through Caddy, 8 tests, seeded fake account | Helmi | Change 1 merged 12 Dec (#209): CI smoke job green on `main` ([run](https://github.com/Helmi-Megdiche/GOFAST_Repo/actions/runs/48900065115)). Not a required check yet (Helmi decides after about a week green). Change 2 (api-mode fakes checked against the contract, `@fastgo/contract/check`): in review. Rows: T01, T06, T10, T37 in `docs/spec/recette.md` |
| #290 | Dispatch with the rules of the driver (BO-06, BO-07, R301, R302, R304): migration 0044, driver profile routes, phone assignment | Claude session (Helmi reviews) | PR #291, in review: rows T14 and DR19. Left: `positionLost` and `callOnly` (slice 6), R303 (slice 5), vehicle-to-parcel check (G-41), the back-office screens |
| #234 | Cash sessions (FIN-06, R304, R701-R705): migration 0035, the six routes, the worker pass for late handovers | Helmi | C1-C2 contract and domain merged (PR 257). C3 built on `wip/c3`, not pushed: the module `apps/api/src/cash`, 23 HTTP int tests (T27, T45, DR27-DR29, EX17, CC2), Schemathesis runs, worker loop `cash`. Left: the branch review (REVIEW.md, high risk), the mission finish that records the cash (P1c, #230) and the call of `cash_blocked` by dispatch (P2), the driver screens; C4 (A22 Caisses du jour) in PR #299 |
| #235 | H1 hardening proofs on staging (T57 to T61) | Helmi | Staging guard and backups with a restore test merged (#236, T57 script ready, waits for staging). WAF PR in progress: Caddy with Coraza and OWASP CRS, `WAF_ENGINE`, smoke job in blocking mode, `infra/proof/waf/t58.sh` (T58 ready, waits for staging). PR 2b (GH-235) ships the Caddy image to staging through the deploy (`gofast-caddy` by digest, four-word forced command). Once it merges, staging may be bootstrapped; make the `gofast-caddy` package private on GHCR after its first push. PR 3: `infra/proof/t59/t59.sh` (T59 ready, waits for staging; the live-screens row is a SKIP until phase 2d) |

## Waiting for a decision

| Item | Waiting for | Who |
|---|---|---|
| #163 map pin (OpenStreetMap) | OK on the proposal on the issue (self-hosted Protomaps + MapLibre) | Helmi |
| #166 home hero | Design choice | Helmi |
| #14, #15 staging and deploy to staging | Host order, then `infra/servers/setup.sh`. Temporary host abroad, fake data only | Helmi |
| Real phone tests (G2) | 3 Android phones and an iPhone (GOFAST cannot lend them now: the team finds them) | Helmi |
| Required checks before merge | Turn them on in the repo settings | Helmi |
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
| 1 | Ala | #120b, #140, #152, #161; balance and e-mail routes (#125) |
| 2 | Helmi | Decide #163 and #166 |
| 3 | Helmi | Order the staging host, then run `infra/servers/setup.sh` |
| 4 | Helmi | Driver app (`apps/driver`, #49 to #52). A1 (sign-in on the API, cookie transport) in review. **Driver app, known gap:** the fixture drivers and their PINs are still in the production bundle (the mock is not tree-shaken, `usesApi()` is a runtime parse); gate the mock imports in A2, before any real build |
| 5 | Helmi, Ala | Build on the team decisions below; nothing waits on GOFAST (#189) |
| 6 | Helmi, Ala | Back-review before Fri 8 Jan 2027: up to 12 merged PRs on high-risk paths (money, rights, sign-in, personal data, states, contract, grants, migrations) with no fresh verdict, found with `bash .github/scripts/waiting-list.sh --audit <days>`. Money and rights first, one fresh review each. Only a Blocking finding reaches a human, and it blocks go-live |
| 7 | Helmi, Ala | Before go-live: compare a fresh database with one upgraded from the previous main, as the real separate DB users (schema, grants, RLS). Write the result here |

## Before launch

| Item | Why | Who |
|---|---|---|
| Pricing limit `PRICING_LIMIT_PER_MINUTE` (120 per minute, PROVISIONAL, #161) | Signed-in callers are counted by account, but guests behind one mobile carrier IP are still counted together: raise the value (or measure it on staging) before launch | Ala |

## Rule kept

Nobody sets `NEXT_PUBLIC_API_DOMAINS=auth` for real use until `account` is switched too. With `account` on, the profile is on the API and every screen without an API route is hidden and says so (table in `apps/web/CLAUDE.md`). Still to move before `auth` goes live: the return balance read in the order flow, which waits for an API route (#125).

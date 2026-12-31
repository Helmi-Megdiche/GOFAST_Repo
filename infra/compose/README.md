# Compose stack (#14)

PostgreSQL + PostGIS, PgBouncer, Redis, S3-compatible storage (SeaweedFS), and the apps: `migrate` (one-shot), `api`, `ws`, `worker`, `web`, `backoffice`, `driver`. Fake values only in `.env.example`.
The images are built from `infra/docker/` (one image for api, ws, worker and migrate; one each for web, backoffice and driver). Caddy and the staging override are below.

## Laptop

```
cd infra/compose
docker compose --env-file .env.example up -d --build --wait   # db-setup, then migrate, then api, ws, worker, web; backoffice, driver
./check.sh                                                    # 106 checks, exit 1 if one fails
docker compose --env-file .env.example down -v                # stop and erase the data
```

Host ports are on 127.0.0.1 and away from the usual ones (Windows reserves ranges around 5433 to 5632):
PostgreSQL 15432, PgBouncer 16432, Redis 16379, S3 18333, web 13000, api 14000 (ws and worker only inside the network). Caddy is the one exception: 18080 and 18443 on the laptop, and 18444 for the back office (`backoffice` and `driver` publish nothing).

To run the migrations from your own checkout instead: `pnpm --filter @fastgo/api db:migrate` with
`DATABASE_MIGRATOR_URL=postgres://fastgo_migrator:<FASTGO_MIGRATOR_PASSWORD>@127.0.0.1:15432/fastgo`.
Direct to PostgreSQL, never PgBouncer (advisory lock, one transaction per file). The `migrate` service does the same
from the api image. The API itself uses `fastgo_app` through PgBouncer.

Passwords go into connection URLs: on staging use URL-safe characters (letters, digits, `-`, `_`).
Only values identical in every environment may be `NEXT_PUBLIC_*`: they are inlined into the web image at build time (`SITE_URL`, `API_DOMAINS`), and one image goes to staging and production. Per-environment values stay runtime variables.
`SITE_URL` (default `http://localhost:13000`) is the public origin of the site: the web image's canonical links (`NEXT_PUBLIC_SITE_URL`) and, as `PUBLIC_WEB_URL`, the link of the tracking SMS in `api` and `worker`. An origin: scheme, host and port, no trailing slash. The api refuses any other shape and, with `APP_ENV=production`, refuses to start without it; the worker sends no tracking SMS without it (the `sms.tracking` rows stay pending). Staging sets `PUBLIC_WEB_URL` to `https://${STAGING_DOMAIN}` in `compose.staging.yaml`, like `ALLOWED_ORIGINS`, because the server's env file carries no `SITE_URL` (CI inlines it into the image). `check.sh` reads the value inside the `api` and `worker` containers.
The staff invitation (ADM5) links to the back-office, so the `worker` reads `PUBLIC_BACKOFFICE_URL`, an origin: `BACKOFFICE_URL` in the laptop and smoke env files (`https://localhost:18444`, Caddy's back-office port), `https://${BACKOFFICE_DOMAIN}` on staging (`compose.staging.yaml`, the host of `ALLOWED_ORIGINS`). There is no default: empty, the invitations wait in the outbox, and with `APP_ENV=production` the worker does not start without an `https` origin. An existing `.env.local` needs `BACKOFFICE_URL` added.
The seven app containers run read-only (`/tmp` is a tmpfs), without capabilities and with `no-new-privileges`; the code is owned by root.

## Web against the real API (laptop)

The web image uses mock data unless it is built with the API domains. Copy `.env.example` to `.env.local` (git-ignored) and add:

```
API_DOMAINS=auth,orders,pricing,account
SITE_URL=https://localhost:18443
ALLOWED_ORIGINS=https://localhost:18443,https://localhost:18444,https://driver.localhost:18443
```

`ALLOWED_ORIGINS` must hold every address you open: without it the API refuses every write that carries the session cookie. The site, the back office and the driver app are three origins. On staging `compose.staging.yaml` builds the list from `STAGING_DOMAIN`, `BACKOFFICE_DOMAIN` (a host, with its port if it is not 443; unset: left out) and `DRIVER_DOMAIN` (required). On the laptop the site and the back office are both `localhost`, and cookies ignore the port: signing in on one replaces the session of the other (use a private window).

```
docker compose --env-file .env.local up -d --build --wait
./check.sh                                       # reads .env.example itself; it does not rebuild web
```

Then open `https://localhost:18443/fr`.

### Reading the SMS code

**Laptop only, fake data. Never on staging or production.** The fake SMS sender sends nothing and logs no code. The code waits in `core.outbox` until the worker's next pass (every 2 s), so stop the worker first:

```
docker compose --env-file .env.local stop worker
# ask for the code in the browser, then (phone in +216XXXXXXXX form):
docker compose --env-file .env.local run --rm -T --no-deps -e PGPASSWORD=fake-worker --entrypoint psql db-setup \
  -h pgbouncer -p 5432 -U fastgo_worker -d fastgo -Atc \
  "select payload->>'code' from core.outbox where topic='sms.code' and processed_at is null and payload->>'phone'='+21621000001' order by created_at desc limit 1"
docker compose --env-file .env.local start worker   # it closes the row and empties it
```

A code lasts 5 minutes. Sign-in, sign-up and code sending are rate limited per address (`LIMITS` in `apps/api/src/auth/auth.service.ts`).

### Smoke seed and code helper (#183)

For the full-stack smoke job: start the stack **without the worker** (`--scale worker=0`), so the codes wait in the outbox.
- `smoke/sms-code.sh +216XXXXXXXX [purpose] [env-file]` prints the latest waiting code for that phone (digits only, exit 1 if none). It refuses to run when the env file says `APP_ENV=production` or the running `api` has `NODE_ENV=production`.
- `node smoke/seed.mjs [api base] [env-file]` creates the fake customer (`+21621000090`, password `smoke-fake-password-1`) and the fake merchant (`+21621000093`, password `smoke-fake-merchant-password-1`, SMK-11) the smoke tests sign in with, through the real API, all fake and public. Run twice, it changes nothing the second time.
- The same seed (GH-224) creates five fake staff accounts, `<role>.smoke@fastgo.example` for admin, agent, logistics, cashier and accountant, password `smoke-fake-staff-password-1`, a fixed fake TOTP secret (`SMOKE_STAFF` in `seed.mjs`, encrypted with the public fake `TOTP_KEY` of the env file, which production refuses). The account rows are inserted by the compose database superuser (the login `db-setup` uses; the app and the migrator have no INSERT right on `core.accounts`), the password hash comes from the api's own `Passwords` class, and the second factor is enrolled by the migrator login through `core.staff_totp_enrol`, the definer behind `staff:totp enrol` (the admin first with no `--by`, the others by the admin). `staff:totp enrol` itself makes a random secret, so the seed calls the definer with the known one. No API route, no change to the sign-in. The seed (customer and staff) refuses unless the env file's `SITE_URL` is a localhost origin and its `COMPOSE_PROFILES` includes `setup` (the staging example has neither), and it refuses `APP_ENV=production` in the file, a running api with `NODE_ENV=production`, and any api address that is not local. The smoke admin is enrolled with no `--by` (the first-setup exception), which the database refuses once another admin is enrolled: on a database where an admin was enrolled by hand the seed stops with a short error, so the smoke stack stays on its own fresh database (the agent is enrolled `--by` the smoke admin). it needs `pnpm install` (it loads `apps/api/src/auth/password.ts` and `totp.ts`) and prints the staff ids and e-mails, never the secret.
- `smoke/totp.mjs` is a small RFC 6238 helper: the smoke test computes the code the authenticator app would show for that secret.
- `smoke/smoke.env` is `.env.example` plus the values that put the web on the real API behind Caddy (`API_DOMAINS`, `SITE_URL=https://localhost:18443`, `ALLOWED_ORIGINS` with Caddy's three origins and the VPN name of `vpn-net.test.sh`, `WAF_ENGINE=On`). One file, because the seed and the helper take one env file.
- `smoke/smoke-helpers.test.sh` tests the helper with a stub docker, `seed.mjs` with a stub api and a stub `psql` (`seed.test.mjs`, also `totp.mjs` against the RFC 6238 values and, where `apps/api` loads, against the api's own TOTP code) and that `smoke.env` agrees with `.env.example` (CI runs it).

### Smoke tests (full stack, #183)

The Playwright tests SMK-01 to SMK-40 drive the website, the back office and the driver app against the real API through Caddy (`apps/web/e2e-smoke/`, `apps/web/playwright.smoke.config.ts`). CI runs them in the job `e2e-smoke` (not a required check). To run them on your PC you need Docker Desktop, Node 24 and pnpm (`pnpm install`, then once `pnpm --filter @fastgo/web exec playwright install chromium`). On Windows run the commands below in **Git Bash**: the helpers are `.sh` scripts and the tests start them with `bash`.

```
cd infra/compose
docker compose --env-file smoke/smoke.env down -v                                    # a clean start (see below)
docker compose --env-file smoke/smoke.env up -d --build --wait --scale worker=0     # no worker: the codes stay in the outbox
node smoke/seed.mjs https://localhost:18443 smoke/smoke.env                          # the fake account; run twice, it changes nothing
cd ../..
pnpm --filter @fastgo/web test:e2e:smoke                                             # about 3 minutes once the stack is up
(cd infra/compose && docker compose --env-file smoke/smoke.env down -v)                  # when done
```

- **Kept database.** SMK-07 puts the seed account's name back, so a second run on a kept stack starts from the same state (only the rate limits below can stop it). The traces under `apps/web/test-results` hold the fake passwords, SMS codes and phones of the run: never point the suite at a real stack.
- **`down -v` between runs.** The tests make an account, an order and a cancel in the stack's database, and the API limits sign-ups, sign-ins and codes per address and per phone (`LIMITS` in `apps/api/src/auth/auth.service.ts`: 5 sign-ups per hour, 5 sign-ins per phone per 15 minutes, 10 codes per 15 minutes). A run uses 1 sign-up, 2 sign-ins on the seed phone and 2 on the merchant's (the delivery day has its own), and 1 failed sign-in (the seed adds a sign-in on each phone). Several runs within a quarter of an hour on the same stack can hit a limit: erase and start again, or wait.
- Start the stack **with `--scale worker=0`**. A running worker sends the SMS and empties the code, and the tests and the seed refuse to continue. The delivery day (below) starts the worker itself once its codes are read, and stops it at its end; after an interrupted run, stop it with `docker compose --env-file smoke/smoke.env stop worker`.
- A first stack start builds the five images: api, web, caddy, backoffice and driver (a few minutes). The web and the driver app are built with the API domains: after a change in an app build again (`--build`).
- The Chromium of Playwright does not trust Caddy's own certificate; the config ignores it (`ignoreHTTPSErrors`). Another address: `SMOKE_BASE_URL=https://... pnpm --filter @fastgo/web test:e2e:smoke`; the back office and the driver app: `SMOKE_BACKOFFICE_URL` (default `https://localhost:18444`) and `SMOKE_DRIVER_URL` (default `https://driver.localhost:18443`); another env file: `SMOKE_ENV_FILE`.
- A failed run leaves `apps/web/playwright-report-smoke` (open it with `pnpm --filter @fastgo/web exec playwright show-report playwright-report-smoke`) and traces in `apps/web/test-results/artifacts-smoke`. Container logs: `docker compose --env-file smoke/smoke.env logs api web caddy`.
- Order of the tests: a `setup` test (stack up), then `smoke.spec.ts` top to bottom, one worker. SMK-03 to SMK-06 (quote, order, tracking, cancel) and SMK-09 (the seeded agent signs in with a TOTP code through `POST /v1/staff/sessions` and lists that order with `GET /v1/orders`; another customer does not see it, DR03 and T60 on the real stack, API level) are one serial group: a failure skips the rest of it. SMK-09 runs in that group after SMK-06 and before SMK-07 and SMK-08. Then `apps.spec.ts`: SMK-18 (the seeded admin signs in on the back office with a TOTP code, after one wrong code) and SMK-19 (staff create a driver, who does the first launch and signs in with the PIN on the driver app); SMK-19 is skipped when SMK-18 saved no session.
- **The delivery day** (`day.spec.ts`, project `day`, SMK-20 to SMK-29, about a minute; alone: `pnpm --filter @fastgo/web test:e2e:smoke --project=day`). One serial group, so a failure skips the rest of the day. Logistics creates a driver, their zones and a vehicle; a customer orders on an Android phone; the agent confirms; logistics dispatches from A06; the driver picks up, delivers with the recipient's code and hands the cash in; the cashier counts and the accountant settles the gap (recette T01, T14, T15, T22, T27). Each step is done by the role that has the right: the seed makes a fake admin, agent, logistics, cashier, accountant, operations manager and customer service (run it again on an older stack to add the missing ones). The recipient's link is only in an SMS, so `smoke/recipient-link.sh <order id> smoke/smoke.env` mints one as the worker does (same guards as `sms-code.sh`). It needs no other test of the suite.
- **The money rehearsal** (`money.spec.ts`, project `money`, SMK-30 to SMK-40, about a minute and a half; alone: `--project=money`). One serial group, a new merchant at each run. A file with wrong lines, two COD deliveries, two parcels failed twice and returned (a merchant's and an individual's), the caisse, the COD payout, the monthly invoice, a claim, a credit note by three people, the archive (recette T08, T18, T24, T25, T28, T30). `smoke/days-ago.sh <cash-session|invoice-draft|claim> <id> smoke/smoke.env` moves the dates of that one thing back, for the rules that need days to pass; it runs on the local smoke stack only (the guards of `seed.mjs`). Two moments can turn it red with no fault: midnight in Tunis from Monday to Tuesday between the count and the payout, and the end of a month between two deliveries. On a kept stack, a run that stops between the individual's return and its payment leaves the seed customer owing the fee: erase the stack.
- A staff code is good once: a second run within the same 30 seconds on a kept stack answers a plain 401 (the API gives the same 401 for every staff sign-in refusal; `replay` is only the reason in the audit log). Wait half a minute, or erase the stack. A failed staff sign-in counts toward the per-account limit, and several wrong codes in a row lock the account (the run makes one).


## Caddy (the only public door)

Caddy is the only service with public ports (80 and 443). Every other port is on 127.0.0.1. It serves three hosts, all behind the WAF:

| Host | Laptop | Staging |
|---|---|---|
| website | `https://localhost:18443` | `STAGING_DOMAIN`, ports 80 and 443, `basic_auth` |
| driver web app | `https://driver.localhost:18443` | `DRIVER_DOMAIN` (required), ports 80 and 443, the same `basic_auth` |
| back office | `https://localhost:18444` | the server's own address and the VPN address, never public, no `basic_auth` |

**Back office** (SSH tunnel): Caddy listens on 8443 in its container, always published as `127.0.0.1:${BACKOFFICE_PORT:-18444}`, whatever `CADDY_BIND` says. From your machine: `ssh -L 18444:127.0.0.1:18444 <login>@<server>`, then `https://localhost:18444`. The certificate is Caddy's own (`BACKOFFICE_TLS=internal`), so the browser warns once. No HSTS there.

**Back office on the VPN** (ZC3): `compose.vpn.yaml`, added by `deploy.sh` when `staging.env` sets `VPN_ADDRESS` and `VPN_SUBNET`, publishes the same back office on the WireGuard address too, on the same port. That site answers `VPN_SUBNET` only (403 for any other source; the image refuses to start with a wider range). Set-up and devices: `infra/servers/README.md`.

**`X-Gofast-Door`**: Caddy writes on every request which way it came in, `public`, `vpn` or `tunnel`, over whatever the client sent. With `STAFF_ACCESS=backoffice` (staging and the smoke job; `any` on the laptop) the api and ws refuse staff on `public`. Each host also writes for itself only (SEC5): a write that carries the session cookie or opens a session, and the live channel, need an `Origin` that is in `ALLOWED_ORIGINS` and is the address the request was sent to. A customer's or driver's session cannot write on `vpn` or `tunnel`.

**`STAGING_DRIVER_APP`** (staging only, `closed` by default): the Android driver app cannot send the `basic_auth` password, because its session token uses the same `Authorization` header. With `open`, on the driver host only, the app's own calls pass without it (its token on the driver routes, the four calls of the first launch and PIN, its error report, its live channel); everything else, and any browser, still gets the password (`Caddyfile`, `wall_open`). See `infra/servers/README.md`.

**`STAGING_CLIENT_PASS`** (staging only, unset or empty = closed by default; PROVISIONAL): the same problem for the Android customer app, solved with a second secret (64 lowercase hex, `openssl rand -hex 32`) that a DEV APK sends in `X-Gofast-Staging-Pass`. On the website host only, it opens `/v1` without `/v1/staff`; the app's live channel and the street map file pass from the app's origin, with no header. Caddy removes the header before any upstream and from its logs (`Caddyfile`, `wall_client`). See `infra/servers/README.md`.

The driver image holds the built app and a small static Caddy (`infra/docker/driver.Caddyfile`, port 8080). Its build (`check:dist:api`: auth, missions and cash on the API) fails if a fake PIN, the fake SMS code or a dev tool is in the bundle.

On the driver and back-office hosts: `/v1/live` goes to `ws:4001`, `/v1/*` to `api:4000`, everything else to `driver:8080` or `backoffice:3000`, except `/tiles/tunisia.pmtiles` on the back office (the map of the phone order), read from `TILES_DIR` as on the website. The website's routes, in `Caddyfile`:

| Path | Goes to |
|---|---|
| `/v1/*` | `api:4000` (Next never forwards `/v1`); with two api copies (`--scale api=2`) the calls take turns, and a call that cannot connect to a copy goes to the next (T59) |
| `/ws/*` | `ws:4001`, the `/ws` prefix removed: `/ws/health` is 404 (SEC5): the health of the ws process is read inside the stack only. The WebSocket path for clients is `/ws/` |
| `/stats/matomo.js`, `/stats/matomo.php` | `matomo:80`, the `/stats` prefix removed (FE-09, only with `compose.analytics.yaml`; otherwise 502) |
| everything else under `/stats` | 404 (the Matomo admin is never public) |
| `/tiles/tunisia.pmtiles` | the street map file in `TILES_DIR` (default `infra/compose/tiles`, empty: 404 and no map; see `infra/data/tiles/README.md`); readable cross-origin (CORS, `Range` preflight) for the Android client app |
| everything else | `web:3000` |

The address search (CMD-02) is not behind Caddy: the service `search` (profile `search`, off by default) is asked by the api only. Its data is in `SEARCH_DIR` (default `infra/compose/search`); see `infra/data/search/README.md`.

An answer whose app sent no `Content-Security-Policy` gets Caddy's, which loads nothing (SEC5); a file that runs as a worker takes the policy of its own answer, so the web and back-office apps give `/_next/static` one. A method that is not GET, HEAD, POST, PUT, PATCH, DELETE or OPTIONS is 405 at Caddy.

Web pages carry their own security headers (`apps/web/next.config.ts`): an enforced `Content-Security-Policy`, `X-Content-Type-Options`, `Referrer-Policy` and `X-Frame-Options`. Caddy sets `X-Content-Type-Options` and `Referrer-Policy` with the same values, so a hit on the web port (13000) and a hit through Caddy answer alike; the page policy follows the app's scripts, so it lives with the app, and Caddy leaves it as it is.

Caddy replaces `X-Forwarded-For` and `X-Real-IP` with the real client address (`header_up ... {remote_host}`) and drops client values, removes `Server`, and adds HSTS on staging and production. The api counts sign-ins per IP, so a forged `X-Forwarded-For` must not change the counted address: `check.sh` proves it with the per-IP limit.

**`TRUST_PROXY`**: the laptop stack runs through Caddy, so `.env.example` sets `TRUST_PROXY=1` (one hop). Staging fixes it at `1` in `compose.staging.yaml`. Without Caddy in front, keep `0`. The api (14000) and web (13000) host ports stay on 127.0.0.1 on the laptop only, for tools; there the forwarded header is client-written, so test limits through Caddy. **Staging publishes no api, ws or web host port** (`ports: !reset []` in `compose.staging.yaml`): with `TRUST_PROXY=1` anyone reaching 14000 directly could forge the client address. `check.sh staging` reads the config and tries the connection.

Laptop: `https://localhost:18443/fr` (ports 18080 and 18443, Caddy's internal certificate, `curl -k`). Ports are not 80, 443 or 8080 because those are often taken on a laptop; a server sets `CADDY_BIND=0.0.0.0`, `HTTP_PORT=80`, `HTTPS_PORT=443`.

## WAF (Coraza + OWASP CRS in Caddy)

Caddy is built with the `coraza-caddy` module (`infra/docker/caddy.Dockerfile`: xcaddy, builder and runtime images by digest, module pinned at v2.6.2, and two Go libraries raised to their fixed versions). The CRS is embedded in the module. The `waf` snippet in `Caddyfile` runs before every route of the three hosts, `basic_auth` included.

- **`WAF_ENGINE`** is `Off`, `DetectionOnly` or `On`, nothing else. compose has no default for it (a missing value stops the stack) and the image entrypoint refuses any other spelling (`on`, empty): a typo never starts a Caddy with the WAF off.
- Laptop: `.env.example` says `DetectionOnly` (logs, blocks nothing). The smoke job: `smoke/smoke.env` says `On`, so the smoke tests are the false-positive test on real flows. Staging: set it in the server's env file. Start in `DetectionOnly`, read the logs for a clean week, then `On` ([À FIXER] date with Helmi). The proof is `infra/proof/waf/t58.md`.
- **Body size**: 5.5 MiB in total (the 5 MiB attachment plus multipart overhead). Above it Caddy answers 413. One route takes more: `/v1/order-imports` (PRO-02, a 10 MB file) allows 10.5 MiB, for that exact path on the website host only: the website imports the `waf` snippet twice with the same rules, and the path has its own `handle` block. There is no separate limit for JSON and form fields (`SecRequestBodyNoFilesLimit` is not implemented in Coraza): the API enforces its own.
- **Audit log**: JSON on stdout (`docker compose logs caddy`), only transactions that were blocked (403, 413) or flagged (a rule matched), never an app 404 or 500 (`SecAuditLogRelevantStatus "^(403|413)$"`; the recommended file would log every 4xx/5xx). Parts `A`, `H`, `Z`: no request headers, no bodies, so no token or cookie header, password or phone number from a body is written (#185). Part `A` of a logged transaction holds the URI with its query string, part `H` holds the matched value: keep secrets out of URLs. Three kinds of path do hold one: the driver phone's device id (`/v1/driver/devices/`), the recipient link's token (`/v1/recipient-links/`, `/{locale}/d/`) and the token of a campaign's way out (`/{locale}/stop/`, BO-18): the WAF reads and logs them with the secret replaced by `hidden`, the app gets the whole address, and Caddy masks it in its own lines (#185). One case is left: a secret with another character stuck to it (`/fr/d/TOKEN.`), and only when the WAF also flags that request. Response bodies are not inspected (`SecResponseBodyAccess Off`, so streamed HTML is not held).
- **Exclusions**: in the `(waf)` snippet of `Caddyfile`, each `ctl:ruleRemove...` action takes named rules off named fields of the routes it lists, and the comment above it says why. A CRS rule is never switched off without a comment in `Caddyfile` next to the exclusion, naming the request that triggered it.
- Test: `bash infra/compose/waf.test.sh` builds Caddy with Go (1.26) and xcaddy, or takes `CADDY_BIN=<caddy with coraza>`, and runs it against stub upstreams. No Docker. CI runs it in the shell job.
- On staging the image is built by CI (`deploy.yml`, package `<IMAGE_PREFIX>-caddy`, tag = commit SHA) and `deploy.sh` runs it by digest with `--no-build` (`CADDY_IMAGE`). Locally `docker compose build caddy` builds it.
- Caddy is 2.11 here, not 2.10: every coraza-caddy v2 release requires Caddy 2.11.

## The images and their updates (SEC7)

- The run stages hold no package manager: `node` only (api, website, back office), or a Caddy built here from the same versions (`caddy.Dockerfile`, `driver.Dockerfile`). To run `pnpm` or `npx`, use the repo, not a container.
- `.github/workflows/image-scan.yml` builds the five images every Monday, and when a Dockerfile changes, and lists the High and Critical flaws that have a fix in the job summary (Trivy). It is not a required check. To clear a line: take the new digest of `node:24-slim` or `caddy:2.11-*`, or raise the version the table names.

## Staging override

```
docker compose -f compose.yaml -f compose.staging.yaml --env-file <staging env file> up -d --build --wait
./check.sh staging                  # 97 checks (laptop: 106)
```

- `STAGING_DOMAIN` sets the site address, automatic HTTPS. `STAGING_USER` and `STAGING_PASSWORD_HASH` (bcrypt, from `caddy hash-password`) protect **every** route of the website and driver hosts with `basic_auth`: `/fr`, `/v1/*`, `/ws/*` and `robots.txt`. The hash lives in the server's env file, never in git.
- Every answer of these two hosts, 401 included (not a 403 of the WAF), carries `X-Robots-Tag: noindex, nofollow`; `robots.txt` disallows everything.
- **Fake data only on staging.** No `db-setup` profile: `COMPOSE_PROFILES` never includes `setup` (at most `search`), the roles are created once by hand (`infra/servers/README.md`). `APP_ENV` is not `production`.
- Locally: `.env.staging.example` (fake domain `staging.gofast.test`, `CADDY_TLS=internal`, fake password `fake-staging-password`). Start `postgres`, run `db-setup` through the base file (`--profile setup run --rm db-setup`), then `up`. `check.sh staging` finds the domains through `curl --resolve`. It also enrols a fake driver (`driver:enrol`, with `fastgo.staging_enrol` switched on for that call only) and signs in through Caddy with the password.
- `DRIVER_DOMAIN` is required. `BACKOFFICE_DOMAIN` is `localhost:18444` without the VPN, `<name>:18444` with it; `BACKOFFICE_PORT` defaults to 18444.

- On a server the images are not built there: CI pushes `ghcr.io/<owner>/<IMAGE_PREFIX>-api`, `-web`, `-caddy`, `-backoffice` and `-driver` (tag = commit SHA; private packages, `infra/servers/README.md`), and `infra/servers/deploy.sh` sets `API_IMAGE`, `WEB_IMAGE`, `CADDY_IMAGE`, `BACKOFFICE_IMAGE` and `DRIVER_IMAGE` to their digests (`...@sha256:<64 hex>`) and runs `up -d --wait --no-build`. Locally all five default to `gofast-*:local` (built by `--build`).

## Order (same on staging)

1. empty `postgres`, healthy
2. `db-setup.sql` once, by the superuser. Laptop: automatic, passwords from `.env.example`. Staging: by hand, from a terminal, 5 hidden prompts (`infra/servers/README.md`)
3. `migrate` as `fastgo_migrator`, direct. Laptop: waits for db-setup. Staging: the `setup` profile is off, so db-setup is not started and not waited for
4. api, ws and worker start only after `migrate` exited with 0

## Audience measurement (FE-09)

Matomo, self-hosted, in an opt-in third file. `infra/servers/deploy.sh` starts it when `staging.env` sets the four database settings below (all four, or none: a part of them stops the deploy before anything changes). The web image shows the cookie banner only when it is built with `NEXT_PUBLIC_ANALYTICS=matomo` (repo variable `ANALYTICS`, empty by default).

- On the server: once the stack is healthy, `deploy.sh` runs a second `up` for `matomo` (and `matomo-db`). If it fails, the deploy stands and the log says `warning: Matomo did not start`. A release without `compose.analytics.yaml` (a rollback) gives a warning too. A `deploy.sh` older than this needs `setup.sh` run again.
- Removing the settings later does not stop a running Matomo. Stop it on the server (the volumes and their data stay):

```
docker stop gofast-matomo-1 gofast-matomo-db-1
```

By hand (a laptop):

```
docker compose -f compose.yaml -f compose.staging.yaml -f compose.analytics.yaml --env-file <staging env file> up -d --wait
```

- Services `matomo` (5.9.0-apache) and `matomo-db` (MariaDB 11.4 LTS, volume `matomo_db`, no host port). Variables, with fake values, commented out, in `.env.staging.example`: `MATOMO_DB_ROOT_PASSWORD`, `MATOMO_DATABASE_USERNAME`, `MATOMO_DATABASE_PASSWORD`, `MATOMO_DATABASE_DBNAME` (no default, the stack stops if one is missing), `MATOMO_DATABASE_HOST` (default `matomo-db`), `MATOMO_PORT` (default 18081).
- Matomo's admin listens on `127.0.0.1:${MATOMO_PORT}` only. Reach it by tunnel: `ssh -L 18081:127.0.0.1:18081 <login>@<server>`, then `http://127.0.0.1:18081`. Caddy never serves it.
- First run, through the tunnel: the install wizard (database fields come pre-filled from the variables; table prefix `matomo_`), create the super user (password in the team's password manager), then set:
  - one website, **site id 1** (the web build uses `NEXT_PUBLIC_MATOMO_SITE_ID`, default 1), with the site's public URL;
  - Privacy > Anonymize Tracking Data: anonymise visitor IPs, **2 bytes**; do not use the user-ID feature;
  - Privacy > Delete old raw data after **[À FIXER] months** (GOFAST to decide);
  - tracking is **cookieless** (the web sets `disableCookies` before any hit);
  - `config/config.ini.php`, section `[General]`: `proxy_client_headers[] = HTTP_X_FORWARDED_FOR` (Caddy writes the client address there), and `trusted_hosts[] = <STAGING_DOMAIN>`.
- Not done yet (open items): the Matomo and MariaDB images are pulled from Docker Hub on the server, unlike the five app images from ghcr.io (`deploy.yml` does not build them). The WAF (Coraza, CRS) has not been run against `/stats/matomo.php` hits: check `DetectionOnly` logs on staging before relying on the numbers.

## Watching the server (WC8, #32)

Prometheus, Alertmanager, Grafana and central logs (the cahier's tools), in an opt-in file, `compose.monitoring.yaml`. Everything runs on the server; nothing is sent outside except the alerts themselves, which name services, never a person.

By hand (a laptop), then http://localhost:13001 (`admin` and the password):

```
export COMPOSE_FILE=compose.yaml:compose.monitoring.yaml GRAFANA_ADMIN_PASSWORD=fake-grafana
docker compose --env-file .env.example --profile monitoring up -d --wait
```

| Service | What it does | Memory seen (limit) |
|---|---|---|
| `blackbox` | asks the 12 services every 15 s whether they answer, and the public addresses with their certificate | 11 MB (48) |
| `node-exporter` | processor, memory, the disk of Docker's data; no folder of the machine is mounted | 6 MB (48) |
| `prometheus` | keeps the figures 15 days or 2 GB, decides on the alerts (`monitoring/prometheus/alerts.yml`) | 64 MB (400) |
| `alertmanager` | sends the e-mails, calls the watchdog address | 18 MB (192) |
| `fluent-bit` | takes the log lines, removes personal data (`monitoring/fluent-bit/redact.lua`) | 5 MB (64) |
| `loki` | keeps the lines 14 days, looks for new errors | 70 MB (400) |
| `grafana` | the pages, "Apex Delivery server" and "Errors in the code" | 380 MB (512) |

About 550 MB in all, measured on the seven alone with a few hundred fake lines, both pages just opened; it grows with what is kept, up to the limits (about 1.7 GB).

- **Figures of the api:** api, ws and worker serve `/metrics` on port 9464, inside the compose network only (`METRICS_PORT`, set by this file). Labels hold route templates and job names, never an address or a number.
- **Logs:** each container sends a copy of its lines by UDP to `fluent-bit`. A stopped collector never holds a container. `docker compose logs` still works and holds the lines as they were written, 100 MB per container. In the central logs, telephones, e-mails, what follows `?` in an address, the text the WAF quotes and the end of internet addresses are removed. It cannot recognise a name in a sentence: `smoke/log-scan.sh` looks for those of the test database.
- **Alerts:** a service that does not answer for 2 minutes, a public address or its certificate, server errors, a background job that keeps failing or hangs (15 minutes; 3 hours for `campaigns`, `invoice_reminders`, `proof_files`, `recurring_orders`), a new error of the code (below), a process that restarts, the database pool, disk, memory, processor. Every delay and threshold is PROVISIONAL.
- **Not watched:** `matomo` and `search` (optional), backups, the age of the waiting SMS and e-mails.
- **When the whole machine is off** nothing here can tell. `ALERT_WATCHDOG_URL` is for that: an outside service that writes to the team when the calls stop.
- **Tests:** `monitoring/test/monitoring.test.sh` (rules, redaction, configurations, with twins; Docker only); in the smoke job, `smoke/watch.sh` (a stopped service is told, and only it; a browser's error is told once, and the run leaves no other) and `smoke/log-scan.sh`.

## Errors (#32)

Errors in our own code: api, ws, worker, the two Next servers, and the browsers and apps (`POST /v1/client-errors`). Each process writes one JSON line per error (`packages/domain/src/app-error.ts`), the same error at most once a minute. Loki looks every minute and e-mails once per new error; the Grafana page "Errors in the code" lists them.

- **Never written:** an error's message, unless it is a sentence of the JavaScript engine or a React error number; a raw address (only the page or route template); an id of a person, a user agent, an IP address.
- **From outside:** anyone can post a report, so the text of such an e-mail is a stranger's claim. The mail holds only a class name, a fixed sentence with one-word names (`reading 'price'`) or a place in a `.js` file, and says that it is from outside. A file name can still be made of words (`pay-now.js`), never a link. The page template (up to 8 parts of 30 letters, so room for a sentence) is only in Grafana.
- **Reading one:** click its row on the page. A line with a trace id has the request's line beside it: on "Apex Delivery server", put the id in "Containing". The server's places are already source files. For a browser's: `bash where.sh <env file> <web|backoffice|driver> <frame>`. An Android app's maps are in `apps/<app>/sourcemaps/` of the build that made its APK.
- **Why no tracker service:** at rest on empty containers (28 Dec) Bugsink took 318 MB, and GlitchTip 114 MB plus a database and a cache. Both take whatever the browser kits send, personal data included, into a second store. What we lose: marking an error solved, assigning it, the steps before it.
- **Limits:** a message that the SMS or e-mail provider refuses is not an error here, even when our own request was wrong (for e-mails, look for `email_provider_error` in the logs). Lines travel by UDP, so a lost one is an error not told. Without the monitoring they are only in `docker compose logs`. A web or back-office log line that starts like an error line is taken for one. Past its daily count of new errors, an app's others share one alert for that day ("Other errors of web, 2027-01-15"); at most 10 of them a minute are written, and the page shows each. Past 5000 different errors in 7 days the rule fails and tells of none. If Loki or the watch is away for over 20 minutes, errors still in the 7 days may be e-mailed again.
- **PROVISIONAL:** told again after 7 days without it, 20 new errors a day for each server program and 5 for each app that reports from outside (counted by each api copy), the job delays above.

## Pinned images

Every image is pinned by tag and digest. Update the digest on purpose, in a PR.

`clamav/clamav` uses the non-`_base` variant on purpose: it carries a signature database from its build day, so clamd starts without a download. When you bump its digest, the database in the image moves too; on staging freshclam keeps the `clamdb` volume current anyway. A digest bump does not refresh an existing `clamdb` volume (Docker only seeds an empty one): on a laptop, where freshclam is off, run `docker volume rm compose_clamdb` after a bump.

## ClamAV (#215)

`clamav` runs clamd on port 3310 inside the compose network (no host port). The api and the worker read `CLAMAV_HOST` and `CLAMAV_PORT`. The api (GH-230) sends a driver's failure photo to clamd (INSTREAM) before it stores it, and sets `core.files.scanned_at` only after a clean verdict: a photo is never served unscanned, and the api answers 503 while clamd gives no verdict. The api does not start without `CLAMAV_HOST`. The scan job of the worker comes with #27. `check.sh` sends a PING to clamd from both the api and the worker.

- Laptop and CI: `CLAMAV_NO_FRESHCLAMD=true` in the env file, so no signature download on every start (the image's own database is enough for fake data).
- Staging: the variable is unset, so freshclam updates the signatures 12 times a day into the `clamdb` volume.
- First start takes a minute or two (signatures load into memory); `start_period` covers it.
- Memory: about 1.2 GiB once loaded and about 2.4 GiB during a signature reload; `mem_limit` is 3 GiB. On the servers ClamAV runs on P only (stopped on S, started by `failover.sh`), with no host port, so clamd traffic never leaves the host. See `infra/servers/README.md`.
- The worker does not wait for clamav (no `depends_on`): the SMS jobs keep running while clamd is down; the scan job retries.
- `./check.sh` checks that clamav is healthy and that the worker gets `PONG` from clamd.

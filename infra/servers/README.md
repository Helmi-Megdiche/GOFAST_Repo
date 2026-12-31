# Servers (#12)

Two servers, from the cahier ("Technique et sécurité"): Docker Compose on two servers, DDoS protection. Hosted abroad (France or similar), agreed with GOFAST on 17 Nov 2026 (the cahier said Tunisia). Owner: Helmi.

The transfer of personal data abroad needs an INPDP authorisation, which GOFAST is asking for (Helmi).

## 1. Choose the host

Not decided yet (D14). The host is now abroad (France or similar), so the table below, a Tunisian-host survey made on 8 Nov 2026 before the change, is background only. Candidates abroad need quotes or public prices that confirm two data centres and DDoS protection.

| Host | In Tunisia (8 Nov survey) | Two data centres | DDoS protection | Public price | Source |
|---|---|---|---|---|---|
| Ooredoo Business | Yes, Mghira data centre | `[À VÉRIFIER]` | Anti-DDoS platform in the data centre (2017 article), an "offre Anti-DDos" for businesses | No: quote | [African Manager](https://africanmanager.com/12_ovh-choisit-ooredoo-tunisie-pour-un-hebergement-securise-et-reglementaire/), [Kapitalis](https://kapitalis.com/tunisie/?p=24837) |
| Orange Tunisie | Yes, Tier III data centre in Kalaa Kebira, Sousse (May 2025) | `[À VÉRIFIER]` (only this site is documented) | `[À VÉRIFIER]` | No: quote | [WMC](https://www.webmanagercenter.com/2025/05/06/545641/orange-tunisie-inaugure-un-nouveau-data-center-a-sousse-pour-repondre-aux-enjeux-numeriques-de-demain/) |
| Tunisie Telecom (TT Cloud) | Yes, Carthage data centre, Tunis | `[À VÉRIFIER]` (one site listed) | `[À VÉRIFIER]` | No: quote | [Data Center Map](https://www.datacentermap.com/c/tunisie-telecom/datacenters/), [Webdo](https://www.webdo.tn/fr/actualite/tech/tunisie-telecom-lance-tt-cloud/179756/) |
| ATI (ati.tn) | Yes, Tunis | `[À VÉRIFIER]` | Not stated | Old "Cloud first" plan, 4 vCPU, 8 GB, 100 GB, 76 TND/month, listed as discontinued | [whtop](https://www.whtop.com/plans/ati.tn/157850) |

Note (8 Nov): OVHcloud's "VPS Tunisia" page sells VPS hosted abroad, not in Tunisia ([OVHcloud](https://www.ovhcloud.com/en/vps/vps-tunisia)). Abroad hosting is now allowed, so OVHcloud and similar hosts in France are candidates.

Questions for each quote:

1. Can the two servers be in two different data centres (France or similar)? Which ones?
2. Is DDoS protection included, at what level (network, application), and up to what volume?
3. Ubuntu 24.04 LTS image, root SSH access, a fixed public IPv4 per server?
4. Monthly price for the size below, contract length, setup fee, invoice to a company.

Size to ask for (proposal, `[À FIXER]` with GOFAST): per server 4 vCPU, 8 GB RAM, 160 GB SSD, Ubuntu 24.04 LTS, 1 public IPv4. Reason: each server runs the Compose stack of CLAUDE.md (api, ws, worker, web, back-office, PostgreSQL + PostGIS, Redis); the cahier gives no size. **ClamAV (#215)** runs on P only, inside the Compose network with no host port (clamd has no auth or TLS, so its traffic never leaves the host). On S it is stopped, and `failover.sh` starts it. It uses about 1.2 GiB once its signatures are loaded and about 2.4 GiB during a reload, with `mem_limit` 3 GiB. With 8 GB, P is too tight (the plan for P is about 9.7 GB), so ask for **12 to 16 GB**.

Record the decision here:

| Check | Answer |
|---|---|
| Host and offer | `[HÉBERGEUR]` |
| Data centres of server 1 and server 2 | `[À VÉRIFIER]` |
| DDoS protection | `[À VÉRIFIER]` |
| Size and monthly price | `[À FIXER]` |

## 2. SSH keys (each engineer, once)

The script reads public keys from GitHub, so no password or private key is ever shared.

```powershell
# Windows PowerShell (macOS and Linux: same command in a terminal)
ssh-keygen -t ed25519 -C "<your-github-login>"
Get-Content $HOME\.ssh\id_ed25519.pub    # copy this line (the .pub file only)
```

Then add it at https://github.com/settings/keys ("New SSH key", type "Authentication key"). Check it shows at `https://github.com/<login>.keys`. Never send the file without `.pub`.

## 3. Set up each server

Copy the script from a clone, from your PC:

```bash
scp infra/servers/setup.sh infra/servers/deploy.sh root@<server-ip>:/root/
ssh root@<server-ip>
less /root/setup.sh                             # read it first
DEPLOY_PUBKEY="ssh-ed25519 AAAA... ci" bash /root/setup.sh   # the CI public key, see "CI deploy to staging"
```

Keep the root session open, then log in from another terminal as your user (`ssh <login-in-lowercase>@<server-ip>`, for example `ssh helmi-megdiche@...`). Close the root session only after that works: root login and the image's default user (`ubuntu`) are turned off.

What the script does:

- one account per engineer, in the group `gofast-admins`, password locked, `sudo` without a password;
- SSH by key only, no root login, only `gofast-admins` may log in;
- `ufw`: incoming traffic denied except SSH, 80 and 443;
- `unattended-upgrades` on (security updates every day);
- Docker Engine and the Docker Compose plugin from Docker's apt repository; the team is in the `docker` group.

Without `TEAM` it sets up the two engineers, and skips a login that `offboard.sh` removed; `TEAM="login login"` replaces that list and brings a removed login back.

It ends with a check list and stops with an error if one item fails. It can be run again, for example to refresh keys after someone adds one on GitHub.

## Rules for later issues

- Docker publishes ports past `ufw`. Bind container ports to `127.0.0.1`; only the reverse proxy listens on 80 and 443.
- To remove someone, taking the login out of `TEAM` does **not** remove the account: run `sudo bash offboard.sh <github-login>` on each server (see below).
- On staging the data ports (PostgreSQL 15432, PgBouncer 16432, Redis 16379, S3 18333) stay on 127.0.0.1. Admin access goes through an SSH tunnel only (`ssh -L 15432:127.0.0.1:15432 <login>@<server>`); never bind them to 0.0.0.0. The api, ws, web, back office and driver app publish no host port at all on staging (Caddy is the only way in). Caddy publishes the back office on 127.0.0.1 and, with the VPN, on the WireGuard address (see "The VPN of the back office").
- Production is #36, backups #30, monitoring #32.

## Database setup (once per database, before the first migration)

The migrations create no role and no password. On a new database, the PostgreSQL superuser runs `db-setup.sql` from a terminal (roles, PostGIS, the `fastgo_public_reader` grant that migration 0005 needs, and the `fastgo_staff_auth` role that migration 0013 needs):

```
psql "postgres://postgres@127.0.0.1:5432/fastgo" -f infra/servers/db-setup.sql
```

The script asks for 5 passwords (migrator, app, readonly, worker, `pgbouncer_auth`) with psql `\password`: hidden prompt, typed twice, hashed on the client with SCRAM-SHA-256, so the plain password never reaches the server, its log or the process list. It stops with an error when it is not run in a terminal or when `password_encryption` is not `scram-sha-256`. It can be run again (it asks again). It mirrors `apps/api/src/int/harness.ts`; change both together. Before the migration step, the script has created, in the same style as `fastgo_public_reader` and `fastgo_order_writer`:

```
create role fastgo_staff_auth nologin;
grant fastgo_staff_auth to fastgo_migrator with inherit false, set true;
create role fastgo_account_eraser nologin;
grant fastgo_account_eraser to fastgo_migrator with inherit false, set true;
create role fastgo_claim_writer nologin;
grant fastgo_claim_writer to fastgo_migrator with inherit false, set true;
create role fastgo_driver_writer nologin;
grant fastgo_driver_writer to fastgo_migrator with inherit false, set true;
create role fastgo_account_writer nologin;
grant fastgo_account_writer to fastgo_migrator with inherit false, set true;
create role fastgo_cash_writer nologin;
grant fastgo_cash_writer to fastgo_migrator with inherit false, set true;
create role fastgo_invoice_writer nologin;
grant fastgo_invoice_writer to fastgo_migrator with inherit false, set true;
```

The grants are SET-only: `fastgo_migrator` can `SET ROLE` to each role but does not inherit its rights. Migration 0013 (GH-25) hands the `staff_totp_*` definers to `fastgo_staff_auth` and stops if its grant is missing. Migration 0016 (GH-23) does the same with `close_account` and `fastgo_account_eraser` (the role that erases a person's identity when an account is closed, R105). On an existing database, run **the statements above** once by hand, as the superuser, before the deploy that carries 0013 (the two `fastgo_staff_auth` statements) and before the deploy that carries 0016 (the two `fastgo_account_eraser` statements; all four if neither migration has run yet). Migration 0031 (GH-24) hands the claim definers to `fastgo_claim_writer` (the only writer of `core.tickets` and `core.ticket_messages`) and stops the same way: run its two statements before the deploy that carries 0031. Migration 0022 (GH-205, driver sign-in) hands the driver definers to `fastgo_driver_writer` and stops the same way: run its two statements before the deploy that carries 0022. Migration 0034 (GH-181, the light account of a guest order) hands its four definers to `fastgo_account_writer` and stops the same way: run its two statements before the deploy that carries 0034. Migration 0035 (GH-234, FIN-06) hands the cash definers to `fastgo_cash_writer` (the only writer of `gestion.cash_sessions`, `cash_entries`, `cash_receipts` and `staff_alerts`) and stops the same way: run its two statements before the deploy that carries 0035. Migration 0063 (INV1, FIN-01) hands the invoice issuer to `fastgo_invoice_writer` (the only writer of `gestion.invoices`, `invoice_lines` and `invoice_counters`) and stops the same way: run its two statements before the deploy that carries 0063. Staging does not run db-setup (the `setup` profile is off, see `infra/compose/README.md`), so it needs them by hand too. Then run the migrations as `fastgo_migrator`, direct to PostgreSQL, never through PgBouncer.

`pgbouncer_auth` is the login PgBouncer uses to look up the app logins (`auth_query` on `pgbouncer.get_auth`, created by the script). It sees the hash of `fastgo_app`, `fastgo_readonly` and `fastgo_worker` only. No password or hash is written in a PgBouncer file.

On a laptop or in CI there is no terminal: pass the 5 passwords as psql variables (`-v pw_migrator=x ... -v pw_pgbouncer=x`, fake values only). `infra/compose` does this for you. A real host never uses this mode.

## Back-office second factor: enrol and reset (GH-25)

`TOTP_KEY` (32 bytes, base64) encrypts the TOTP secrets of the back-office accounts. It is required in production and is set in the server env file next to `AUTH_SECRET`; generate it on the host (`openssl rand -base64 32`), never reuse the fake value of the example files, never send it by chat or e-mail. Staff sign-in is checked against the API's `ALLOWED_ORIGINS` (GH-192): set `BACKOFFICE_DOMAIN` (the back-office host, no scheme, with its port when it is not 443: `localhost:18444` until the VPN) in the same env file, or the back-office cannot sign anyone in. In production `ALLOWED_ORIGINS` must list the site, the back-office and the driver host, all https.

`ALTCHA_HMAC_KEY` (GH-27, 32 characters or more) signs the captcha challenges of the contact form. The api does not start without it, and production refuses the fake value of the example files. It goes in the server env file next to `AUTH_SECRET`, made on the host the same way (`openssl rand -base64 32`). The api also needs the file store: `S3_ACCESS_KEY` and `S3_SECRET_KEY` (the SeaweedFS keys, already in the env file; production refuses the fake secret key) and, optionally, `S3_BUCKET` (default `gofast-files`).

`CLAMAV_HOST` (GH-230, required) and `CLAMAV_PORT` (default 3310) say where clamd listens: the api scans a driver's failure photo there (INSTREAM over TCP) before it stores it. The api does not start without `CLAMAV_HOST`; with clamd down, a photo upload answers 503 and nothing is stored. In `infra/compose` they default to `clamav` and 3310.

The enrol and reset commands have no screen. An engineer from the ops team runs them on the staging host, in the repo checkout, with the operator login and the same `TOTP_KEY` as the running api:

```
DATABASE_MIGRATOR_URL=postgres://fastgo_migrator:<password>@127.0.0.1:15432/fastgo TOTP_KEY=<the server value> pnpm --filter @fastgo/api staff:totp enrol <account-id> --by <admin-id> [--label <text>]

pnpm --filter @fastgo/api staff:totp reset <account-id> --by <admin-id> --reason "<text>"
```

- `<account-id>`, `<admin-id>` are uuids. `enrol` names the admin who does it (`--by`, an active admin who is already enrolled and is not the account itself); it is written to the audit as the actor. `--by` may be left out only for the very first admin, while no admin is enrolled yet; that exception closes once one is. `enrol` prints one `otpauth://` address, once; it is not stored. The engineer gives it to the person in person or over a channel the person controls (not in a ticket, a chat history or a log), and the person types or scans it into an authenticator app. `reset` clears the enrolment (lost phone); the account then enrols again with `enrol`. It needs `--by` (another admin than the account) and a `--reason`; both are audited.
- When `TOTP_KEY` changes, the stored secrets cannot be decrypted. Every enrolled account must be reset (`reset`) and enrolled again (`enrol`) with the new key. Plan this before rotating the key.
- The migrator login can `SET ROLE fastgo_staff_auth`, so the "second admin" check on `reset` is a trace, not a control against the operator: whoever holds that login can reach the definers' data without a second person. Only the audit row and the access to the login protect it.
- `reset` also ends every open session of the account: the person signs in again after the next `enrol`.
- A person invited from the back office (ADM5) links their own app from the e-mail, so `enrol` is for the first admin and for an account that was `reset`.
- The accounting roles (`accountant`, `management`) need the approval of a `management` account, and the last active one cannot be disabled from the API. If that person has left and nobody else holds the role, no route helps: an engineer with the migrator login sets another trusted staff account to `management` in SQL, with the written approval of the company, and records it in the incident log.

## Notifications on the web app (FE-13)

`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT` (FE-13, web push) go in the server env file. The three or none: without them push is off. Make the pair on the host with `node -e "const e=crypto.createECDH('prime256v1');e.generateKeys();console.log(e.getPublicKey('base64url'),e.getPrivateKey('base64url'))"` (public key first); `VAPID_SUBJECT` is a `mailto:` or `https:` address. compose gives the private key to the worker only. Changing the pair ends every browser subscription. The worker also needs outbound HTTPS to the push services (`fcm.googleapis.com`, `updates.push.services.mozilla.com`, `*.push.apple.com`, `*.notify.windows.com`).

## Notifications of the Android app (APP-04)

`FCM_PROJECT_ID`, `FCM_CLIENT_EMAIL` and `FCM_PRIVATE_KEY` go in the server env file. The three or none: without them the app offers no notification. The api gets the project id only, the private key reaches the worker alone. In the Firebase console, open the project that holds the app `tn.gofast.client`, then Project settings, Service accounts, "Generate new private key": the JSON file gives `project_id`, `client_email` and `private_key` (keep it on one line, with its `\n`, between double quotes). Delete the file afterwards. The worker needs outbound HTTPS to `oauth2.googleapis.com` and `fcm.googleapis.com`.

## E-mails (Resend or Brevo)

### Resend

In the server env file: `EMAIL_PROVIDER=resend`, `RESEND_API_KEY`, `EMAIL_FROM_ADDRESS` (on a domain verified at Resend), and if needed `EMAIL_FROM_NAME`. Leave `EMAIL_DAILY_LIMIT=` empty: it is then 100, the free plan. Without a verified domain, set `EMAIL_FROM_ADDRESS=onboarding@resend.dev`: only the Resend account's own address receives, every other recipient is refused. The worker needs outbound HTTPS to `api.resend.com`.

On the domain in Resend, keep open and click tracking off (click tracking would rewrite the links, which hold secret tokens). Resend keeps the content of the e-mails 30 days, codes and invitation links included.

The test command below prints `accepted by Resend`. At the daily limit the e-mails wait as described below. Past the free plan's 3,000 a month, Resend answers `monthly_quota_exceeded`: the e-mails are held and Exploitation gets the "limit reached" alert until the quota is back.

### Brevo

In the server env file: `EMAIL_PROVIDER=brevo`, `BREVO_API_KEY`, `EMAIL_FROM_ADDRESS` (a sender verified at Brevo), and if needed `EMAIL_FROM_NAME` (default `Apex Delivery`) and `EMAIL_DAILY_LIMIT` (empty: 300, the free plan). compose gives the provider to api, ws and worker, and the rest to the worker only; the worker does not start with `brevo` and no key or address. The worker needs outbound HTTPS to `api.brevo.com`, and the server's public address must be authorised in Brevo's account (else every send is refused with 401).

`SMS_DAILY_LIMIT` (default 500, provisional) is the most SMS the worker sends in 24 hours, whatever causes them: a tenth is kept for codes to accounts (password reset, sign-in in the app, driver registration); codes asked without an account (sign-up, guest order, Google phone step) stop at 60 %, notices at 5/6, campaigns at 1/2. Past a share the messages wait and Exploitation gets one alert a day, and one more if codes to accounts wait too.

In Brevo, keep the previews of transactional e-mails off and set a retention rule for the logs (1 month is the shortest): the messages hold codes and invitation links. On the free plan Brevo adds a "Sent with Brevo" mark.

To try the settings (it sends one real e-mail and counts under the limit): `docker compose ... exec worker node dist/test-email.js <address> [fr|ar|en]`. It prints `accepted by Brevo`, or why not (`quota`, `refused`, `busy`, `message refused`, `unknown`) with exit code 1. Then look in Brevo's transactional logs: a sender that is not verified can be accepted first and refused there.

The worker counts the e-mails over a rolling 24 hours and stops before the limit, because past it Brevo may accept a message and hold it. The receipts of the contact form are at most a sixth of the limit (3 a day for one address; one still waiting after 24 hours is dropped; they raise no alert), the order confirmations and invoice reminders two thirds, the staff invitations five sixths, the e-mail codes all of it. A held e-mail waits (no try counted; an e-mail code still expires), the SMS still leave, and Exploitation gets one alert a day and reason in the back-office (limit reached, account refused, or six failures in a row). After a failure the worker waits 30 seconds, then longer, up to 15 minutes; an e-mail code never waits more than 30 seconds.

## SMS for tests (textbee)

textbee.dev turns an Android phone into an SMS gateway. It is for tests until a launch provider is chosen, and `SMS_PROVIDER=textbee` is refused in production.

In the server env file: `SMS_PROVIDER=textbee`, `TEXTBEE_API_KEY` and `SMS_ALLOWED_PHONES` (the test phones, comma separated; any other phone gets nothing, only a line in the log). compose gives the provider to api, ws and worker, and the rest to the worker only; the worker does not start with `textbee` and no key or phone. The worker needs outbound HTTPS to `api.textbee.dev`.

The gateway phone must be on, with the textbee app allowed to send SMS. The free plan sends 50 messages a day and 300 a month. Set `SMS_DAILY_LIMIT=50` with it, so that notices and campaigns stop first and codes keep the last places; an SMS to an unlisted phone does not count. A message waits while the phone is off, so a code may arrive after it has expired. textbee stores the messages readable (codes and links included): use test accounts only.

## Webhooks of the merchants (XA4, PRO-07)

`WEBHOOK_SECRET_KEY` (32 bytes, base64) goes in the server env file; compose gives it to the api and the worker. It seals the signing secrets of the merchants' webhooks. Generate it on the host (`openssl rand -base64 32`), never reuse the fake value of the example files (production refuses it). Without it no webhook is created (503) or sent. When it changes, the stored secrets cannot be opened and every send fails: the merchants must delete their webhooks and add them again. The worker needs outbound HTTPS (port 443) to the merchants' addresses; it refuses every address that is not public. GOFAST's own public addresses are not refused: a merchant can make the worker send a POST to them, so never open a service to a source address just because it is one of our servers.

## Shopify app (XC8, PRO-08)

`SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET`, `SHOPIFY_KEY_ID` and `SHOPIFY_PRIVATE_KEY` go in the server env file, all four or none; compose gives them to the api and the worker. Without them the `/v1/shopify` routes answer 503 and the worker sends nothing for Shopify. The private key is an RSA key made on the host (`openssl genrsa 2048`), kept there only, written in base64 on one line (`base64 -w0 key.pem`); its public half is registered with the app at Shopify, which gives `SHOPIFY_KEY_ID`. No Shopify access token is stored: the worker asks one when it needs it. It needs outbound HTTPS to `*.myshopify.com`, and Shopify reaches `POST /v1/shopify/webhooks` from outside, so no password wall may stand in front of that route or of the other `/v1/shopify` routes (they carry their own `Authorization`).

## Recurring orders (CMD-11)

The worker makes the recurring orders as the customers, so compose also gives it the app login (`APP_DATABASE_URL`, `fastgo_app` through PgBouncer, built from `FASTGO_APP_PASSWORD`) and the api's `AUTH_SECRET`. Nothing new goes in the server env file. A worker without them (or without `REDIS_URL`) makes no recurring order and logs one warning at start.

## Watching the server (WC8, #32)

Prometheus, Alertmanager, Grafana and the central logs. What they watch: `infra/compose/README.md`, same title. `deploy.sh` starts them once the stack is healthy; if they do not start, the deploy stands and the log says `warning: the monitoring did not start`. A `deploy.sh` older than this needs `setup.sh` run again.

1. In `staging.env`: `GRAFANA_ADMIN_PASSWORD` (`openssl rand -base64 24`, kept in the team's password manager). This alone turns the watch on.
2. The five e-mail settings, all or none: `ALERT_EMAIL_TO`, `ALERT_EMAIL_FROM`, `ALERT_SMTP_HOST` (host:port), `ALERT_SMTP_USER`, `ALERT_SMTP_PASSWORD`. With Brevo they are the SMTP login and an SMTP key (not the API key), and the sender must be a verified one. Without them the alerts are on the Grafana pages only, and each deploy says so. A new error of the code is e-mailed once ("To check: New error: ..."), with no "Solved": the page "Errors in the code" has the rest (`infra/compose/README.md`, "Errors").
3. Optional: `ALERT_WATCHDOG_URL`, the https address of an outside "dead man's switch" service, set to expect a call about every 6 minutes and to write to the team after 15 minutes of silence. It is the only way to hear that the whole machine is off. It receives no personal data.
4. A value with a `$` goes in single quotes. Deploy.
5. Open Grafana by tunnel: `ssh -L 13001:127.0.0.1:13001 <login>@<server>`, then http://localhost:13001, user `admin`. Caddy never serves it, and nothing of it is on the VPN.
6. Prove it once, with nobody else on staging: `docker stop gofast-worker-1`. Within 3 to 4 minutes the e-mail "[Apex Delivery] Urgent: worker does not answer" arrives; `docker start gofast-worker-1`, and "[Apex Delivery] Solved" follows within 6 minutes.

Ports `GRAFANA_PORT` (13001) and `LOGS_PORT` (15140, UDP) are on 127.0.0.1 only: nothing to open in the firewall. Images come from Docker Hub.

A changed password or setting applies at the next deploy. Removing the settings does not stop what runs:

```
docker stop gofast-prometheus-1 gofast-alertmanager-1 gofast-grafana-1 gofast-loki-1 gofast-fluent-bit-1 gofast-node-exporter-1 gofast-blackbox-1
```

## Google sign-in (GH-212)

`GOOGLE_CLIENT_ID` (the OAuth client id of the website, one or several separated by commas) is set in the server env file next to `AUTH_SECRET`. Without it the Google sign-in answers 503. Never reuse the fake value of the example files (`fake-client-id...`): the api refuses it in production, because every Google sign-in would answer 401.

The web build's `NEXT_PUBLIC_GOOGLE_CLIENT_ID` (repo variable `GOOGLE_CLIENT_ID` of `deploy.yml`) must be one of the ids listed in the api `GOOGLE_CLIENT_ID`: a different id makes every click answer 401 (audience), and a web id with no id on the api makes it answer 503. The web build does not refuse a `fake-` id, so check the variable before a release.

## Secrets and backups on the host

Checklist for each host. Open choices are marked `[À FIXER]`.

- [ ] Database passwords are generated on the host (for example `openssl rand -base64 32`), one per role, never reused, never sent by chat or e-mail.
- [ ] The app reads them from files owned by root with mode 600 (or Docker secrets), not from a `.env` readable by every engineer account.
- [ ] `log_statement` is not `all` or `ddl` while passwords are set.
- [ ] Backups are encrypted before they leave the server, the key is kept off the server (staging has a named exception, see "Password" below), and a restore is tested (#30).
- [ ] Who may read the secrets: `[À FIXER]` with Helmi.

## Backups on staging (#30, #235)

Scripts in `infra/proof/backup/`, run **on the staging host as root**, fake data only. Every proof script starts with the staging-only guard (`infra/proof/lib/staging-only.sh`: it refuses unless `GOFAST_ENV=staging`, the target is `STAGING_DOMAIN`, that name resolves only to `STAGING_HOST`, and a `.tn` name is `staging.<name>.tn` or under it: every other `.tn` is production). The backup scripts run on the host, so the guard also requires `STAGING_HOST` to be an address of this machine (`ip -o addr`), and they read `GOFAST_ENV`, `STAGING_HOST` and `STAGING_DOMAIN` only from `restic.env`, never from the inherited environment. A refusal still writes a `fail` line to `backup.log`. If `/etc/hosts` has a `127.0.1.1 <fqdn>` line (Debian and Ubuntu installers add one), the name resolves to loopback and the guard refuses: remove that line or point it at `STAGING_HOST`.

- **What is saved.** `backup.sh` makes one restic snapshot with `db.dump` (`pg_dump -Fc` through `docker compose exec`, no host port), `globals.sql` (`pg_dumpall --globals-only --no-role-passwords`: the roles), `counts.tsv` (row count of every table in `core` and `gestion`) and `s3.tar` (the SeaweedFS `/data`, copied live). The counts and the dump see the same data: one psql session opens a `REPEATABLE READ` transaction, exports its snapshot, counts in it and stays open while `pg_dump --snapshot=<id>` runs, then commits, so a write during the backup cannot cause a false FAIL. It writes one JSON line to `/var/log/gofast/backup.log` (`ok`, `fail`, or `incomplete` when restic exits 3: snapshot made but some files unreadable, with its id; the script then exits 3) and removes its working files. It never forgets or prunes.
- **Repository.** A Storage Box **sub-account** over SFTP, never the main account. `/opt/gofast/secrets/restic.env` (root, mode 600; the script refuses any other mode) holds `RESTIC_REPOSITORY`, `RESTIC_PASSWORD_COMMAND`, `GOFAST_ENV=staging`, `STAGING_HOST` and `STAGING_DOMAIN`. root's SSH key for the sub-account and its pinned `known_hosts` entry live on the host (an unavoidable exception: an unattended backup needs a key).
- **Password: `[À FIXER]` Helmi chooses one.** (a) The password stays off the server: `RESTIC_PASSWORD_COMMAND` reads a file you put there for setup and delete after; then the timer cannot run unattended and a person starts each backup. (b) Named exception: the password file stays on the host (root, mode 600). The timer runs alone, but anyone who gets root on the host can read the backups and, with the SFTP key, reach the repository; the encryption then protects only a stolen Storage Box, not a stolen host. **In use on staging since 30 Dec 2026: (b)**, a provisional team value that Helmi can change; Helmi keeps a copy of the password off the server. The live server is decided apart.
- **Schedule: daily at 02:30 UTC on staging** (provisional team value, since 30 Dec 2026). `systemd/gofast-backup.timer` ships with no active `OnCalendar`: the value is set on the host in `/etc/systemd/system/gofast-backup.timer.d/schedule.conf`. Install, as root, after the schedule and the password choice are set. The unit must not run scripts from `/opt/gofast/repo` (owned by `deploy`, which would then get root): install the scripts into the root-owned `/opt/gofast/bin` and copy them again after every change.

  ```
  install -d -m 755 -o root -g root /opt/gofast/bin /opt/gofast/bin/backup /opt/gofast/bin/lib
  R=/opt/gofast/repo/infra/proof
  install -m 755 -o root -g root $R/backup/backup.sh $R/backup/restore-test.sh /opt/gofast/bin/backup/
  install -m 644 -o root -g root $R/backup/restore-compose.yaml /opt/gofast/bin/backup/
  install -m 644 -o root -g root $R/lib/staging-only.sh $R/lib/backup-common.sh /opt/gofast/bin/lib/
  install -m 644 -o root -g root $R/backup/systemd/gofast-backup.* /etc/systemd/system/
  systemctl daemon-reload && systemctl enable --now gofast-backup.timer
  ```

  The service is hardened (`NoNewPrivileges`, `PrivateTmp`, `UMask=0077`, `ProtectSystem=strict` with write access only to `/opt/gofast`, `/var/log/gofast` and its own runtime and cache directories; restic's cache is `/var/cache/gofast-backup`). Run `restore-test.sh` from `/opt/gofast/bin/backup/` too. Check with `systemd-analyze security gofast-backup` and a first run by hand (`systemctl start gofast-backup`): the hardened service ran on staging on 30 Dec 2026 with status `ok`.
- **Retention: `[À FIXER]`.** How many snapshots to keep and what pruning is allowed. Nothing is pruned today. The sub-account can delete (T57, 30 Dec 2026), so the protection is the snapshots of the Storage Box: keep the automatic ones on. The recovery was tried from a manual snapshot, not yet from an automatic one, and what was saved after the snapshot is lost.
- **Restore test.** `restore-test.sh` restores the latest snapshot into a throwaway project `gofast-restore-<date>` (`restore-compose.yaml`: no published port, data in tmpfs), applies `globals.sql` first (the `postgres` role lines removed), creates the database from `template0` (no postgis, topology or tiger from the image left to clash with the dump), runs `pg_restore --exit-on-error`, compares the row counts with `counts.tsv`, prints `PASS` or `FAIL` and the seconds, tears the project down, and refuses if that project name exists. Any error while loading is a FAIL, whatever the counts say. It never touches the running `gofast` project. Disk needed: about twice the size of the dump plus the SeaweedFS data in `/opt/gofast` (size not measured yet: `[À FIXER]`).
- **Known limits.** The SeaweedFS copy is a live `tar` of `/data`: a write during the copy can make it inconsistent, and it is only checked as a readable archive, not restored into SeaweedFS. `[À FIXER]` pause the s3 service during the copy, or use `weed backup`, later. T57 is a manual test: `infra/proof/backup/t57.md`. The tests are `infra/proof/test/*.test.sh` (fake restic, docker and getent; run in the CI shell job).

## CI deploy to staging (#14 PR 4)

`.github/workflows/deploy.yml` builds the api, web, caddy (WAF), back-office and driver images once per commit on `main` (after CI is green), pushes them to GHCR tagged with the full commit SHA, takes the five digests from the push itself, then asks the staging host to deploy that commit over SSH. No host, address, key or token is in the repo: they are secrets of the GitHub environment `staging`.

**The `deploy` user.** `setup.sh` creates it with a locked password and one `authorized_keys` line that starts `restrict,command="/opt/gofast/deploy.sh"`. `restrict` turns off at once every forwarding, pty, `~/.ssh/rc` and any option added to sshd later. Whatever the client asks for, sshd runs only `deploy.sh`, which reads `SSH_ORIGINAL_COMMAND` and accepts exactly `deploy <40-hex sha> <api sha256:64hex> <web sha256:64hex> <caddy sha256:64hex> <backoffice sha256:64hex> <driver sha256:64hex>` or `rollback` (six words after `deploy`; a tag, an uppercase digest or a missing word is refused); anything else is refused before any action.

**Why `deploy` is in the `docker` group.** It has to pull images and run `docker compose`, and the docker group is root-equivalent on the host (a member can mount `/` in a container). That is accepted on purpose: the forced command is the only limit. Nobody can get a shell, a port forward or another command with that key, and `deploy`'s home, `.ssh` and `authorized_keys` belong to root, so `deploy` cannot replace the line. If the key leaks, the attacker can deploy or roll back a commit of `main` and nothing else; rotate it (below).

**What `deploy.sh` does.** It takes a lock (one deploy at a time), checks the SHA is an ancestor of `origin/main` in `/opt/gofast/repo` (the compose files come from that checkout), refuses a commit that is older than the one running, logs in to GHCR with the read-only pull token (stdin, throwaway docker config), pulls the five images **by digest** (`image@sha256:...`, never a tag: a tag can be moved, a digest cannot, so what CI built is exactly what runs), checks that all five pulled images carry the `org.opencontainers.image.revision` label equal to the commit (else refused before `compose up`, nothing changed; this stops a valid commit being paired with another real image, it is not proof against a forged build: signing is a follow-up) and that the web image has the label `tn.gofast.site-url` (`deploy.yml` sets it only when `SITE_URL` and `API_DOMAINS` are good, so an image with made-up data or a false address never runs, by hand either), runs compose with the staging override (`migrate` first, `up -d --wait`), then checks `/v1/health` and `/fr` on the site and `/` and `/v1/health` on the driver host through Caddy (with the staging password), and `https://localhost:<BACKOFFICE_PORT>/fr` for the back office (no password is sent there; its certificate is Caddy's own, so it is not checked, on this machine's loopback only). With the VPN it also asks the back office on the VPN address, and only warns when there is no answer. It keeps the `current` and `previous` releases in `/opt/gofast/state`, one line each: the SHA and the five digests (api, web, caddy, backoffice, driver), so a rollback also runs by digest. If a health check fails it redeploys `previous` and exits non-zero (1: refused, or failed and rolled back; 2: the rollback itself failed). `rollback` with no `previous` is refused. A first deploy that fails has nothing to roll back to.

**An older commit never replaces a newer one.** CI runs finish in any order, so the deploy for commit A can arrive after the one for its successor B. `deploy.sh` refuses it (`older than current, use rollback`) unless the running commit is an ancestor of the requested one; the same commit again is fine. That run is **red on purpose**: nothing was changed, and a red run for an old commit after a newer one is deployed is expected. To go back deliberately, use `rollback`. "is not a release record (sha and five digests)" means `state/current` or `state/previous` is damaged or was written before the back office and the driver app shipped (three digests): look at the file, move it out of `state/`, then deploy again; there is no rollback until the deploy after that.

**Rollback is code only.** Migrations go forward only. A release that changes the schema must be backward compatible: expand (add the column or table, keep the old code working) in one release, contract (drop the old one) in a later release. Never ship a migration that the previous version cannot run against. After a rollback past a release that has migration 0014 (the address book), followed by a roll forward, the migrator runs `select core.address_book_backfill();` once: the older code wrote the old shape of the saved addresses and recipients again, and the function puts it right (idempotent, returns the number of copies it made).

**Set up the host once** (after `setup.sh` and the database setup above):

1. Run `setup.sh` with the CI public key: `sudo DEPLOY_PUBKEY="ssh-ed25519 AAAA... ci" bash setup.sh`. The script refuses anything that is not one plain `ssh-ed25519` line. Generate the pair on your PC (`ssh-keygen -t ed25519 -C ci -N ""`), give the server the `.pub` only, put the private file in the `STAGING_SSH_KEY` secret, then delete it from your PC.
2. Fill `/opt/gofast/deploy.env` (root:deploy 640): `GHCR_OWNER` (lowercase owner), `GHCR_USER` (login the pull token belongs to), `REPO_URL` (https URL of the repo), `IMAGE_PREFIX` (the value of the repository variable of that name, step 4). Read as data, never sourced.
3. Create `/opt/gofast/secrets/staging.env` (the compose env file for staging, see `infra/compose/README.md`; it must set `WAF_ENGINE` to `DetectionOnly` or `On`: compose has no default and the stack does not start without it, and `APP_ENV`, `development` or `production`: `deploy.sh` refuses any other value or none) and `/opt/gofast/secrets/staging-basic-password` (the staging basic-auth password in clear, one line: the health check logs in with it; the file is root:deploy 640, in a 750 directory). Fake data only on staging. For the two apps: `DRIVER_DOMAIN` (required: the driver app's host, no scheme, not `STAGING_DOMAIN`), `BACKOFFICE_DOMAIN=localhost:18444` (required while there is no VPN: any other value stops the deploy; with it, see "The VPN of the back office"), and optionally `BACKOFFICE_PORT` (default 18444; if you change it, change `BACKOFFICE_DOMAIN` with it). **DNS:** the driver host needs its own record pointing to the same server as the site; Let's Encrypt then gives it its certificate (ports 80 and 443). For audience measurement (FE-09, optional): `MATOMO_DB_ROOT_PASSWORD`, `MATOMO_DATABASE_USERNAME`, `MATOMO_DATABASE_PASSWORD` and `MATOMO_DATABASE_DBNAME`, all four or none, and `MATOMO_PORT` (default 18081, not a port of the site or the back office). With them `deploy.sh` also starts Matomo, and a Matomo that fails is only a warning (`infra/compose/README.md`, "Audience measurement"). Any value that holds a `$` needs single quotes: compose would cut it and print a part of it, so `deploy.sh` refuses it. For the same reason choose passwords without a `'`: single quotes cannot hold one.
4. Put the GHCR pull token in `/opt/gofast/secrets/ghcr-token` (root:deploy 640): a classic personal access token with `read:packages` only, from an account that can read the images.
   **The five images must be private, and GitHub never makes a public package private again.** The first ones (`gofast-api`, `gofast-web`, `gofast-caddy`, `gofast-backoffice`, `gofast-driver`) went public at their first push, so they stay public until they are deleted. The deploy refuses public images. Create private ones once, by hand, under another prefix (here `apex`):
   1. On a PC with Docker, sign in with a classic token that has `write:packages`: `docker login ghcr.io -u <login>` (the token is typed at the prompt).
   2. In Git Bash, create the five packages with an empty image. A package first pushed by a person is private: `for n in api web caddy backoffice driver; do printf 'FROM scratch\nLABEL first=1\n' | docker build -t ghcr.io/<owner in lowercase>/apex-$n:first - && docker push ghcr.io/<owner in lowercase>/apex-$n:first; done`
   3. On GitHub, your profile, Packages, each of the five, Package settings: check that it says **Private**, and under "Manage Actions access" add this repository with the role **Write**.
   4. Set the repository variable `IMAGE_PREFIX` to `apex`. The next deploy run checks that the five exist and are private before it pushes, and that no visitor can read them after. Its warning "These images cannot be deployed" must be gone.
   5. Sign out (`docker logout ghcr.io`) and delete the token. Delete the old public packages only once a deploy with the new ones has worked.
5. Add to the GitHub environment `staging` the secrets `STAGING_HOST`, `STAGING_SSH_KEY`, `STAGING_KNOWN_HOSTS` (the server's host key line, from `ssh-keyscan -t ed25519 <host>` checked against the console, never trusted on first use), and to the repository the variables `SITE_URL` and `API_DOMAINS` (inlined into the web image at build time). `SITE_URL` is the public address of the site, `https://` and a host name with nothing after it; `API_DOMAINS` is `auth,orders,pricing,account`. **Set both before the three secrets**: until then the build job warns that the image cannot be deployed, and once the secrets exist the deploy job fails and deploys nothing (`.github/scripts/deploy-settings.sh`). Until the three secrets exist the deploy job is green and says in its summary that it deployed nothing.
6. Check the Caddy login box in a browser once, then run `deploy.sh` by hand over SSH with a known SHA.

**Rotate the deploy key.** Generate a new pair, run `setup.sh` again with the new `DEPLOY_PUBKEY` (it rewrites the one line), replace `STAGING_SSH_KEY`, run the workflow, delete the old private key everywhere.

**Rotate the GHCR pull token.** Create the new token, write it over `/opt/gofast/secrets/ghcr-token`, run a deploy to prove it works, then revoke the old one on GitHub.

**Tests.** `infra/servers/test/deploy.test.sh` (fake docker, curl and git, plus broken copies of `deploy.sh` that must fail it) and `setup-deploy.test.sh` (needs root in a throwaway container, with apt and network; it never touches a real host) run in CI as the job "Shell scripts and workflows". The second one also starts a real `sshd` in the container and logs in over loopback with a throwaway key: `deploy <bad>` gets `deploy.sh`'s refusal, `bash` and `-N -L` are refused, and a locked password plus a key still logs in (`UsePAM yes`). In the container only, `pam_loginuid` is set to optional, because a container cannot write `/proc/self/loginuid`. On Windows run them in a container: `docker run --rm -v "$PWD/infra/servers:/s:ro" ubuntu:24.04 bash /s/test/deploy.test.sh`.

### The VPN of the back office (ZC3, T60)

The back office has two ways in and no public one: the WireGuard VPN for the team, and the SSH tunnel for a named admin when the VPN is down (or not set up yet). On both, the staff sign-in with its second factor still applies.

**Set it up once**, after `setup.sh` and before the first deploy that uses it:

1. Choose a private range `10.x.y.0/24` with x and y picked at random (common ones such as 10.0.0 and 10.1.1 clash with office and home networks). The server is `10.x.y.1`. Never write the real one in the repository.
2. Copy the script like `setup.sh` (`scp infra/servers/vpn.sh ...`) and run it on the server:

   ```bash
   sudo VPN_ADDRESS=10.x.y.1 VPN_ENDPOINT=<the server's public name or IPv4> bash vpn.sh setup
   ```

   It makes the server's key on the server, opens UDP 51820 (`VPN_PORT` changes it), starts WireGuard at boot and ends with a check list. It refuses a missing or made-up value before it changes anything. Open the same UDP port in the hosting provider's own firewall, if it has one.
3. DNS: a record for the back office's name (a name of its own, not the site's nor the driver app's) that points to `10.x.y.1`. The address is private: outside the VPN it leads nowhere. A home router that refuses private answers needs the name in the device's hosts file instead.
4. In `staging.env`: `VPN_ADDRESS`, `VPN_SUBNET` and `BACKOFFICE_DOMAIN=<name>:18444`, as `vpn.sh setup` prints them. Run `setup.sh` again first if the `deploy.sh` on the server is older than ZC3. Then deploy. `deploy.sh` refuses half a setting, a public address and a wrong range. It never opens the back office to the public instead.
5. The browser warns once about the certificate: it is Caddy's own. Accept it on each device. Do not install Caddy's root certificate on staff devices: whoever steals its key from the server could then imitate any site to them.

**Add a device** (one entry per device, never shared). The person installs the WireGuard app, chooses "Add empty tunnel" and sends the **public** key only. The private key never leaves the device.

```bash
sudo bash vpn.sh add <login>-<device> <public-key>   # prints the lines to paste in the app
sudo bash vpn.sh list                                # names, addresses, last connection
sudo bash vpn.sh remove <login>-<device>             # a lost device, or a person who leaves: at once
```

The VPN gives a device the back office's port and a ping, nothing else: not SSH, not the database, not the internet. An address is never given twice, so an old log line names one device.

**The SSH tunnel** (VPN down, or no VPN yet). From your PC, with your own login (not `deploy`):

```bash
ssh -L 18444:127.0.0.1:18444 <login>@<server>
```

Keep it open and go to https://localhost:18444 (if `BACKOFFICE_PORT` is changed, use that port in both places). sshd logs who opened it (`sudo journalctl -u ssh | grep 'Accepted publickey'`), and the audit log says `door: tunnel` on the sign-in. The tunnel does not depend on the VPN and nothing in `vpn.sh` touches SSH. Procedure and evidence of T60: `infra/proof/t60/t60.md`.

**Who may sign in as staff, and from where.** `STAFF_ACCESS=backoffice` (the default on staging): the API refuses staff sign-ins, invitations and staff sessions on the website's and driver app's hosts (403), so a stolen staff password is of no use from the internet. Customers, merchants and drivers see no change. `STAFF_ACCESS=any` in `staging.env`, then a deploy, opens those hosts to staff again.

- An invitation link of a staff member opens only on a device on the VPN. Without the VPN, only on a computer with the tunnel open.
- If WireGuard stops, the site stays up and deploys still work: Docker may publish on the VPN address while it is down (`net.ipv4.ip_nonlocal_bind`, set by `vpn.sh setup`). The firewall rules around the VPN address live and die with the interface; Caddy's own check of the source address stays.
- `vpn.sh setup` also reserves the WireGuard port (`net.ipv4.ip_local_reserved_ports`, kept across restarts), so that the server never lends it to another program, which would stop the VPN from starting. Nothing to do on the day the server is set up; `vpn.sh check` has a line for it.
- After a change of `VPN_PORT`, change the port in the `Endpoint` line of every device, and delete the old rule by hand (`sudo ufw delete allow <old port>/udp`).
- The staging password refuses the Android driver app: the password (Basic) and the app's session token (Bearer) both use the `Authorization` header. The next paragraph is the way through; whether to use it is Helmi's choice on the day the server is set up.

**The Android driver app and the staging password.** `STAGING_DRIVER_APP=closed` (the default) keeps staging fully closed. `STAGING_DRIVER_APP=open` in `staging.env`, then a deploy, lets the app's own calls pass without the password, on `DRIVER_DOMAIN` only: its token on the driver routes, the five calls made without a token (first launch, PIN and its error report), and its live channel. The website, every other route and browsers still get the password. It keeps people and robots out, it is not what protects the api (a script can copy these requests; the api checks the token and limits the tries). To turn it off, remove the line or set `closed`, then deploy. The app must be built with `VITE_FG_API_ORIGIN=https://<DRIVER_DOMAIN>`. `deploy.sh` and the Caddy image refuse any other value (run `setup.sh` again first if the `deploy.sh` on the server is older than this setting).

**The Android customer app and the staging password (PROVISIONAL: Helmi says yes or no on server day).** The app has the same problem, and also calls many public routes with no token, so no list of routes: a DEV build carries a staging pass of its own, not the staging password. Unset or empty (the default) keeps staging closed to the app.

- What it opens, on `STAGING_DOMAIN` only: with the pass, every `/v1` route except `/v1/staff`. The other staff routes are held by the api (`STAFF_ACCESS=backoffice`, the default): do not set `any` while the pass is set. While the pass is set, the live channel and the street map file also pass from the app's origin without it (the app's WebView cannot add a header there; the live channel still needs a session token). No page, no `/ws`, no `/stats`, nothing on the driver host.
- Turn it on: `openssl rand -hex 32`, then `STAGING_CLIENT_PASS=<that value>` in `staging.env` (no quotes), then deploy. Anything but 64 lowercase hex stops the deploy. Run `setup.sh` again first if the `deploy.sh` on the server is older than this setting.
- Build the app: set `VITE_FG_API_ORIGIN=https://<STAGING_DOMAIN>` and `FG_STAGING_PASS=<the same value>`, then `pnpm --filter @fastgo/client android:apiapk`. Only DEV builds take the pass; a release build and production never do.
- Whoever holds such an APK holds the pass: do not share the APK outside the team. To turn it off, empty the line or remove it, then deploy. To cut off old APKs, and whenever someone who had one leaves the team, change the value, deploy and build again.

## Removing a person: `offboard.sh`

```
sudo DRY_RUN=1 bash offboard.sh <github-login>   # list what would be done
sudo bash offboard.sh <github-login>             # do it, then list what remains for that name
```

Run it as root on every server. It records the login in `/etc/gofast/offboarded`, so that a later `setup.sh` leaves the person out unless `TEAM` names them. It ends the person's sessions, lists their VPN devices (remove them with `vpn.sh remove`), deletes the account with its home directory (so `authorized_keys` goes too), removes a sudoers file naming them (the shared `gofast-admins` group file stays), and lists what remains: group memberships, mail, crontab, files owned by the old uid, mentions under `/etc/ssh`, `/etc/sudoers.d` and `/opt/gofast`. Files it finds elsewhere are listed, never deleted. It can be run again: a second run says there is no account. It refuses `root`, your own login and anything that is not a plain login. A sudoers file is deleted only when every non-comment line names that person; a file that also names someone else is left alone and flagged (`!! <file> names <user> with others: edit with visudo`, counted as left). The leftover search skips `/var/lib/docker` and `/var/lib/containerd` (container volumes use their own uids) and says so. Rotate any secret the person could read; the script cannot do that.

**A removed uid can be given to the next new account.** So any file the script lists as owned by the old uid must be deleted or re-owned before you add someone, or the new person inherits it.

### Staging only: driver enrolment by command (GH-205)

Until the back-office enrolment (G-30), staging enrols a test driver's phone with `pnpm --filter @fastgo/api driver:enrol` (after
`pnpm build`; usage in `apps/api/src/driver/enrol-cli.ts`). Its two database functions refuse unless the database has this setting,
which **only staging** gets, once, by hand (as a superuser or the database owner):

```sql
alter database fastgo set fastgo.staging_enrol = on;
```

Never run this on production. Without it every call answers "for staging only".

### Staging only: a test driver on the real API (GH-205)

`pnpm --filter @fastgo/api driver:sim <command>` (after `pnpm build`; usage in `apps/api/src/driver/sim-cli.ts`) signs in as the driver
enrolled above and plays the phone: `signin`, `duty on|off`, `missions`, `accept <id>`, `refuse <id> <reason>`, `arrived <id>`, and
`run --policy accept|refuse|ignore [--every <s>] [--for <s>]` (on duty, applies the policy to each new offer, off duty at the end or on
Ctrl-C; `ignore` lets offers expire). Offers come from the dispatch route `POST /v1/dispatch/assignments`, not from this command. It reads
`SIM_API_URL`, `SIM_DEVICE_ID` (the device_id `driver:enrol` printed) and `DRIVER_PIN` from the environment, never from the command line, and
keeps the session token in memory only. Before any call it refuses: `NODE_ENV` or `APP_ENV` production, a proxy in the environment (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NODE_USE_ENV_PROXY` in any case, or `--use-env-proxy` in `NODE_OPTIONS`: unset them, a proxy changes where `localhost` leads), a database without
`fastgo.staging_enrol = on` (read with `DATABASE_MIGRATOR_URL`), and a `SIM_API_URL` that is not `localhost`, `127.0.0.1`, `::1` or a host
of `STAGING_API_HOSTS` in `sim-cli.ts` (empty until the staging server exists: add its host there, https only).
Then, before any sign-in (so before any PIN is sent), it asks the API itself: `GET /v1/staging` must answer 200 `{ "staging_enrol": true }` (the API's own read of the database setting, public, nothing else in the answer), or the command stops.

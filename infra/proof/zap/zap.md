# ZAP scan of our own staging, one run per role

Test row: `docs/spec/recette.md`, "Application security" (common flaws, OWASP ZAP), gate G3 "no open critical or high" (#235, PR 5). It covers the website, the back office, the driver app and the API routes of the contract, once for each of 14 roles: a visitor, a private customer, a merchant, a driver, a merchant's API key and the nine back-office roles. Fake data only. A run on the local stack tests the scripts; it is never the evidence.

Write no host name, address, user name or key in this file or in the evidence table.

## What keeps it safe

- **One target.** The scripts take the word `staging` or `local`, never an address. `staging` needs `GOFAST_ENV`, `STAGING_DOMAIN`, `STAGING_HOST`, `DRIVER_DOMAIN`, `BACKOFFICE_DOMAIN` and `VPN_ADDRESS`; a missing or example value, a `.tn` name outside `staging.<name>.tn`, or a name that resolves to anything else, is refused before anything starts (`targets.sh`, over `lib/staging-only.sh`). The server itself must also look like staging: closed by the staging password, `noindex`.
- **ZAP has no way out.** It runs on a Docker network with no internet. Its only neighbour is the gate (`gate.mjs`), which lets through one exact origin, at one pinned address. An SMS, e-mail, map, Firebase or payment provider cannot be reached, whatever a page links to. The report lists the hosts that were refused.
- **Nothing is sent.** The gate passes page reads, the role's API reads, and the few writes named in `routes.json`, each read in the code: they queue no SMS, e-mail, push or webhook. Every other write is refused, new ones too. `accounts.sh off` then counts the messages queued since the start and fails if there is one.
- **No secret to leak.** The accounts have no password. Their sessions last 4 hours, are never lengthened, travel on a pipe and stay in the memory of the scripts and the gate: ZAP never holds one, and none is in a file. The report has no request, answer, attack text or query value, and is searched for the secrets at the end.

## Run on staging

From a PC with Docker, Node 24 and the VPN on, in Linux or WSL (Git Bash is not tested), at the root of the repository, on the commit that staging runs.

1. Nobody else uses staging during the scan. On the server set `WAF_ENGINE=DetectionOnly` in `staging.env` and deploy again: in blocking mode the scan would test the firewall, and an active scan refuses to start.
2. `pnpm install && pnpm --filter @fastgo/contract bundle`, then `export` the six values above (and `HTTPS_PORT` if it is not 443).
3. The passive pass, about 10 minutes:

   ```
   ssh <login>@<server> sudo bash /opt/gofast/repo/infra/proof/zap/accounts.sh on staging \
     | bash infra/proof/zap/zap.sh staging --out zap-passive
   ```

4. The active pass, 3 hours a role at most (on the local stack the longest role, admin, took 35 minutes). Sessions last 4 hours, so run four roles at a time, all at once (`--jobs 4`), with new accounts lines for each group:

   ```
   ssh <login>@<server> sudo bash /opt/gofast/repo/infra/proof/zap/accounts.sh on staging \
     | bash infra/proof/zap/zap.sh staging --active full --jobs 4 --roles visitor,individual,merchant,driver --out zap-full-1
   ```

5. After each pass and each group of roles, always, even after a failure: `ssh <login>@<server> sudo bash /opt/gofast/repo/infra/proof/zap/accounts.sh off staging`. It closes the accounts and their sessions. Exit 1 with a list: a message was queued, find out why before the next pass. `on` refuses to start while the last scan is not closed.
6. Set `WAF_ENGINE` back and deploy.
7. Read `summary.md`. A pass means "no finding in what was scanned", not that the system is safe: the line under the result says how much was scanned, and the last section here says what is not. "Reached" counts the API operations the scan called, "answered 2xx" those that got past the input checks at least once. A page or route that answered a server error is the finding `gofast-5xx`; an app that was down, or a route that mostly refused for too many requests, makes the role incomplete. "Active scan: cut" on a full pass means the time limit came first: that role is incomplete. ZAP lists about five places of a finding that is everywhere, so the places are a sample. Exit codes of `zap.sh`: 0 pass, 1 findings, 2 refused, 3 incomplete (never a pass), 4 a secret was found in the report, which is then deleted.

A High is fixed. A Medium is fixed, or accepted by Helmi with a reason: one entry in `accepted.json` (`rule`, `place`, or `*` for every place, needed when the places are a sample, `reason`, `by`, `date`), by pull request.

## Run on the local stack

Start the smoke stack without its worker (`infra/compose/README.md`), with `WAF_ENGINE=DetectionOnly` in front of `docker compose` for an active scan. Then:

```
bash infra/proof/zap/accounts.sh on local | bash infra/proof/zap/zap.sh local --active quick --roles visitor,admin --out zap-out
bash infra/proof/zap/accounts.sh off local
```

The workflow `ZAP scan (local stack)` does the same on GitHub: five roles when these scripts change in a pull request, all of them when it is started by hand.

## What it does not see

- Writes outside `routes.json`: sign-in, orders, missions, payments, uploads. Their rights and input checks are in the API tests; the external pentest covers them.
- Attacks in the address itself (`/v1/orders/<attack>`): the gate refuses them, because they could reach a route that is not on the list. The API's own tests cover these ids. Query values and the bodies of the ten writes are attacked.
- Script attacks that only work inside the browser (ZAP rule 40026, off): it opens every page in a browser for each attack, which takes hours a role. Left to the external pentest.
- Public tracking and the recipient's link behind a right code: the API refuses an address after 20 wrong ones, and the scan has no right one (`limited` in `routes.json`).
- The next pages of a list: ZAP cannot make a valid cursor, so it sends none.
- Pages that only appear after a click in JavaScript: the spider reads links, it drives no browser.
- Cross-site request checks: the gate adds the right `Origin` itself.
- Pages and answers of an empty account. Staff roles see all of staging's data, a customer only their own.

The scan leaves rows behind on staging: price quotes, and the addresses, recipients and pickup points of the closed accounts.

## Evidence table (one row per run on staging)

| Date (UTC) | Commit    | Pass      | Exit      | High, Medium open, Medium accepted | `accounts.sh off` | summary.md |
| ---------- | --------- | --------- | --------- | ---------------------------------- | ----------------- | ---------- |
| [À FIXER]  | [À FIXER] | [À FIXER] | [À FIXER] | [À FIXER]                          | [À FIXER]         | [À FIXER]  |

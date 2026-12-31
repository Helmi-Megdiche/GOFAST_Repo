# GOFAST platform

Delivery platform for GOFAST (documents and parcels, Tunisia). Three engineers build it, each working with Claude Code. This file is shared: keep it short, change it only through a pull request, and tell the team when you do.

## Product in one paragraph

Customers order a delivery on the website (or the installable web app on iPhone and Android), a driver picks it up and delivers it with proof, the recipient follows it through a personal link without an account, and GOFAST staff run orders, dispatch, cash, invoices (El Fatoora / TTN) and COD payouts from a back-office. Payment is cash or merchant account. Online payment is L3.

- Spec: `docs/spec/fonctionnalites.md` (feature IDs such as FE-01, CMD-03, BO-06). The full cahier des charges is the online doc; ask Helmi for anything not in this repo.
- Business rules: `docs/spec/regles.md` (rules R101–R904, order and parcel states, data model, API routes and the acceptance scenarios for these screens). It is the binding extract of the cahier; when it and a mockup disagree, it wins.
- GOFAST's answers (6 Nov 2026, provisional values, admin-editable): `docs/spec/reponses-gofast.md`.
- UI reference: `docs/ui/` (152 screens). Read `docs/ui/README.md` before any UI work.
- Test matrix: `docs/spec/recette.md` (T01–T61, DR01–DR36, EX01–EX17, CC1–CC4, with level, priority, gate and coverage). When a PR covers a row, update its status and evidence, and put the scenario ID in the test name.
- Project status: `docs/status.md` (done, blocked, next actions). Update it when a PR merges or a blocker clears.
- Delivery tracker: https://helmi-megdiche.github.io/GOFAST_Repo/ is built by GitHub (`.github/workflows/tracker.yml`, `infra/tracker/`) at every merge. It counts from the spec files and from `docs/tracker.json` (state of each L1 feature, the slices, what waits on whom): update the rows your PR changes, in the same PR.
- API reference: `docs/spec/technique-api.md` (the cahier's "Technique et sécurité" extract: routes and roles, idempotency, error format). The contract is `packages/contract/openapi.yaml`.
- Servers: `infra/servers/` (setup script and host checklist). Infrastructure changes go there.
- Lots: L1 = launch (end of week 8), L2 = after launch, L3 = later. Do not build L2 or L3 items unless the ticket says so.

## Stack (decided, do not change without the team)

- Monorepo: pnpm workspaces + Turborepo, TypeScript strict everywhere.
- `apps/web`: Next.js (App Router), React, Tailwind. Public site, order flow, auth, client space, merchant space, recipient link.
- `apps/backoffice`: Next.js. Separate app because it is deployed behind a VPN with 2FA.
- `apps/driver`: React in Capacitor (Android) + PWA (iPhone).
- `apps/client`: the customer's Android app, a Vite SPA in Capacitor that reuses `apps/web`'s screens; `packages/native` (`@fastgo/native`) is what both Android apps share (token in the Keystore, native fetch).
- `apps/api`: NestJS modular monolith, REST + WebSocket, routes under `/v1`. Three processes from one codebase: api, ws, worker. The API is built to match `packages/contract` (below).
- `packages/contract`: `openapi.yaml`, written by hand, is the API contract. **OpenAPI file first**: the web client types are generated from it (`openapi-typescript`), the API is tested against it (Schemathesis), and the spec is never generated from NestJS decorators. Source only, ESM, no JavaScript `dist` (only the bundled spec, `dist/openapi.bundled.yaml`, is built); `apps/api` bundles workspace sources in its own build. A route that is not in the cahier's table carries `x-cahier: addition`.
- `packages/ui`: design tokens (CSS variables plus a Tailwind v4 theme file; v4 has no JS presets), shared components, icons.
- `packages/i18n`: message catalogs fr / ar / en, the product's name and helpers.
- `packages/domain` (`@fastgo/domain`): the business rules as pure functions and types (states, prices, phone, tracking code). No React, Next.js, DOM, storage, Node-only module or catalog, enforced by lint and by a tsconfig without DOM. ESM, source only: `apps/web` transpiles it and `apps/api` bundles it. Rules take amounts, tables and time (`at`) as arguments. Storage, fixtures and mocks stay in the apps. `pnpm test` in this package also runs the suite with the date moved 40 days ahead (RV-08), so CI covers it.
- `packages/woocommerce` (PRO-08): the WordPress plugin merchants download from `/pro/api/woocommerce` (PHP 7.4, WordPress standard: `composer install && vendor/bin/phpcs`), and the zip `apps/web` builds from it. Its texts are in `packages/i18n` (`woocommercePlugin`). `pnpm --filter @fastgo/api test:shop` runs it in a real shop against the real API.
- `packages/shopify` (PRO-08): no code, only the Shopify app's settings (`shopify.app.toml`) and how to create it (`README.md`). The app is `/{locale}/shopify` of `apps/web`, shown inside the Shopify admin, and `/v1/shopify/*` of `apps/api`.
- `packages/config`: shared eslint, tsconfig, prettier.
- Data: PostgreSQL + PostGIS in two schemas (`core`, `gestion`), row-level security, separate DB users, PgBouncer, Redis (sessions, queues), S3-compatible storage. ORM: Drizzle with SQL migrations (RLS and PostGIS in plain SQL). Drizzle replaces the Prisma named in the cahier's tools table (Helmi, 14 Nov 2026).
- No microservices, no RabbitMQ, no Kubernetes.

## Rules that apply to every change

- **Money** is an integer number of millimes (`48500` = 48,500 TND). Never floats. Format with the shared helper only.
- **Time** is stored in UTC, shown in Africa/Tunis.
- **Three languages everywhere**: fr (default), ar (RTL), en. No user-visible string in code; every string goes in `packages/i18n`. Add the key in all three files in the same commit. Arabic needs a native-speaker review before release: add every new Arabic key to `packages/i18n/AR-REVIEW.md`.
- **Product name**: "Apex Delivery" (Helmi, 28 Dec 2026), never with "Express", which is one of its services. The company is "Apex Express Delivery": `__BRAND_COMPANY__`, only as the issuer of a document or in a legal text. GOFAST is only the working name in code and docs. A text never writes the name: it writes `__BRAND__`, or `__BRAND_SHORT__` where the full name does not fit (`packages/i18n/src/brand.ts`). Import a catalog as `@fastgo/i18n/fr`, never the JSON file.
- **RTL**: use logical CSS only (`ms-*`, `me-*`, `ps-*`, `pe-*`, `start-*`, `end-*`, `text-start`). Never `ml-*`, `mr-*`, `left-*`, `right-*`, `text-left` for layout. Numbers, amounts, phone numbers and tracking codes stay LTR inside Arabic text (`dir="ltr"` on that element).
- **Design tokens**: colors, fonts, radii and spacing come from `packages/ui`. No hex values in app code.
- **Dark mode** (ESP-07) is on in the three apps: it follows the device until the person chooses (`packages/ui/src/lib/theme.ts`). Use the themed tokens (`bg-surface`, `text-ink`, `bg-solid`, `bg-bar`...); `bg-white`, `bg-navy` and `text-navy` never change, so keep them for paper and marks on orange. `axe()` reads the contrasts in both modes. Paper stays light: print, PDFs, e-mails, and `data-theme="light"` around a preview.
- **Accessibility**: labels on every input, visible focus, contrast AA, keyboard reachable. axe-core must pass on every page. Never pass a colour class (`bg-*`, `text-*`) to a component that sets its own background, such as `Card`: its own class can win and hide the text (#504). Use its `tone`. The check is `packages/config/e2e/axe.ts`, one copy for the three apps: never call `AxeBuilder` directly, it skips Arabic text.
- **Mobile first**: every web page works at 360 px wide with no horizontal scroll.
- **Secrets**: never in code, never in commits, never pasted into a prompt. Use `.env.local` (git-ignored) and `.env.example` with fake values.
- **Personal data**: test data uses fake names and Tunisian-format fake phones. Never real customer data in fixtures, screenshots or prompts.

## Working with Claude Code

- One ticket = one branch = one pull request. Branch name: `<area>/<ticket-id>-short-name`, for example `web/FE-01-home`.
- Commit messages start with the feature or rule IDs: `FE-01 CMD-02: address search field`.
- For anything bigger than one component, start in plan mode, read the plan, then let Claude build.
- Before opening a PR, run `pnpm lint && pnpm typecheck && pnpm test` and the Playwright screenshot check for touched pages. Fix failures, do not skip them.
- CI (`.github/workflows/ci.yml`) runs on every PR and every push to `main`: lint, typecheck, unit tests, build, Playwright e2e with axe-core, and a Gitleaks secret scan. The e2e runs as three shards on three machines; the check named "E2E (Playwright, axe-core)" sums them up. The rules are in `.github/scripts/changes.sh`: a PR that changes only `docs/**` (except `docs/spec/**`), Markdown files, `infra/**` (except `infra/data/**`) or `deploy.yml` skips the shards, an API-only PR skips them too, and that check is green. The back-office and the driver app each have their own e2e job (`e2e-backoffice`, four shards, and `e2e-driver`, three, like the website's api-mode job `e2e-api`); a PR that touches only `apps/backoffice`, `apps/driver` or `apps/client` skips the web shards but runs those jobs (the client's is `e2e-client`, two shards), and the check also sums those jobs up. `e2e-smoke` (not required, not in that summary) starts `infra/compose` and runs the website, the back-office and the driver app against the real API when `smoke` is true: `apps/api`, `apps/web`, `apps/backoffice`, `apps/driver`, `packages/*`, `infra/compose`, `infra/docker`, `infra/servers/db-setup.sql`, the VPN scripts (`vpn.sh`, `setup.sh`, `offboard.sh`, `vpn-net.test.sh`), root build files. It ends with the T60 rehearsal: the back office through the VPN, then through the SSH tunnel. Every e2e job gets Chromium and its Ubuntu packages from one cache entry (`.github/actions/chromium`), not from the Ubuntu mirror. Never merge a red PR. If a check fails, open the `playwright-report` artifact of the run (one HTML report merged from the three shards; traces of failures are in `playwright-failures-<n>`), fix the cause, and push again. Do not skip, weaken or delete a check to make it pass.
- An e2e test checks one page or one short flow and takes under about 10 s in a usual CI run: its limit is 30 s and a slow runner takes up to 2.7 times as long. Loop over pages outside `test()`, not inside (CI8).
- Every PR is reviewed by another engineer, a human. Claude can draft the PR description; the author reads the full diff before asking for review.
- Do not edit a package owned by another engineer without telling them. Owners: `apps/web`, `apps/driver`, e2e and tests, infrastructure: Helmi (@Helmi-Megdiche). `apps/api` (built by Helmi until 16 Nov 2026), `apps/backoffice`, finance modules and API tests (rights matrix DR/EX, load, TTN outage): Ala (@AlaaSalem12). `packages/ui`, `packages/i18n`, `packages/domain` and `packages/contract` are shared: changes there need one approval from the other owner.
- Review flow, for everyone's work: one branch per PR (`<area>/GH-<issue>-name`). Open a **draft PR at the first push** (CI runs on drafts); never push a branch without a PR. The **PR description is the Report** (the self-check block of `REVIEW.md` C, under 250 words), updated in place each round, with no separate Report comment. The reviewer's verdict starts with one fixed line, `Verdict: final @<full head SHA> tier:high` (`changes` instead of `final`, `low` instead of `high`). A final counts for that SHA only, is void after any new push, and counts only with green CI on that SHA. The PR leaves draft only after a valid final. Up to 3 rounds. Stacks are at most 2 deep. Contract changes (`packages/contract`) merge first, as small additive slices, apart from the code that uses them; regenerate `schema.d.ts` after merging main, never hand-merge it. Migration numbers stay above the highest on main (a unit test in `apps/api` checks it).
- If the spec and the mockup disagree, the spec wins. Note the gap in the PR.
- If Claude is unsure about a business rule, it stops and asks. It does not invent prices, fees, thresholds or legal text. Placeholders stay visible as `[PRIX]`, `[VILLE]`, `[TÉLÉPHONE]`.
- Read `REVIEW.md` before every push. Reviewer findings are binding; disagree with evidence and wait.
- Update this file when a team-wide decision changes. Put app-specific notes in `apps/<app>/CLAUDE.md`.

## Commands

Node 24 LTS (`.node-version`), pnpm 12 through corepack (`corepack enable`). Run everything from the repo root.

If `pnpm` fails with `Cannot find matching keyid`, the corepack bundled with your Node is too old: `npm install -g corepack@latest`, then `corepack enable` again.

| Command | What it does |
|---|---|
| `pnpm install` | Install all workspaces |
| `pnpm dev` | Dev servers. Web: http://localhost:3000 (redirects to `/fr`) |
| `pnpm build` | Production build of every app |
| `pnpm lint` | ESLint. Also fails on physical CSS classes (`ml-*`, `text-left`...) and on hex colors outside `packages/ui` |
| `pnpm typecheck` | `tsc` in strict mode, every workspace |
| `pnpm test` | Unit tests (vitest): the API contract (`packages/contract`: bundles the spec, checks roles, replay, error shape, money and snake_case against the cahier extract, and that the generated types are up to date), money and date formatting (French `14 h 20`), catalog parity, placeholders and the 15-minute guarantee in the catalogs, `AR-REVIEW.md` in sync, and in `apps/web` the mock data layer, form schemas, tracking-code validator and `?type=` parsing |
| `pnpm test:e2e` | Playwright: builds `apps/web`, then routing tests, `/dev/ui`, and every public page at 1440 and 360 px in fr and ar with axe-core and no horizontal scroll. Also: tracking, zone check and contact flows, 5 MB attachment edge, URL as the source of truth on `/suivi`, pages with JavaScript off, focus after submit, header at 900 to 1440 px in fr, ar and en, metadata and hreflang. Screenshots go to `apps/web/test-results/shots` (git-ignored) |
| `pnpm format` | Prettier (never touches `docs/ui`) |
| `pnpm --filter @fastgo/contract generate` | Regenerate `packages/contract/src/generated/schema.d.ts` after changing `openapi.yaml` (the test fails while it is stale) |
| `pnpm --filter @fastgo/i18n ar-review` | Regenerate `packages/i18n/AR-REVIEW.md` after adding Arabic keys |

First time only: `pnpm --filter @fastgo/web exec playwright install chromium`.

Before a PR: `pnpm lint && pnpm typecheck && pnpm test`, then `pnpm test:e2e` for the pages you touched, and compare the screenshots with `docs/ui/screenshots`.

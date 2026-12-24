# GOFAST

Delivery platform for GOFAST (documents and parcels, Tunisia): a public website and order flow, a client space, a recipient link, a driver app, a back-office and one API.

Start with [`CLAUDE.md`](CLAUDE.md): product, stack, the rules that apply to every change, the commands and the review flow.

## Where things are

| Path | What it is |
|---|---|
| `apps/web` | Public site, order flow, sign-in, client space, tracking (Next.js) |
| `apps/backoffice` | Staff back-office: dashboard, orders, dispatch, incidents, cash (Next.js) |
| `apps/driver` | Driver app (React, Capacitor for Android, PWA for iPhone) |
| `apps/client` | Customer's Android app (React, Capacitor), built from the website's screens |
| `apps/api` | API, WebSocket and worker (NestJS), SQL migrations |
| `packages/contract` | `openapi.yaml`, the API contract, written by hand; the types are generated from it |
| `packages/domain` | Business rules as pure functions |
| `packages/native` | What the two Android apps share: token in the Keystore, native fetch, Back, system bars |
| `packages/ui`, `packages/i18n`, `packages/config` | Design tokens and components; fr, ar, en catalogs; shared lint and TypeScript settings |
| `infra/` | Compose stack, Docker images, server setup, staging proof scripts |
| `docs/spec/` | The cahier des charges extract: features, business rules, test matrix, API reference, GOFAST's answers |
| `docs/ui/` | The 152 mockup screens. Read `docs/ui/README.md` before any UI work |
| `docs/status.md` | What is done, in progress and blocked |
| `REVIEW.md` | Review rules. Read before every push |

## Run it

Node 24 and pnpm through corepack, from the repo root:

```
corepack enable
pnpm install
pnpm dev
```

The website opens on http://localhost:3000. The other commands (lint, typecheck, tests, e2e, contract types) are in the table at the end of `CLAUDE.md`. To run the website against the real API on a laptop, see `infra/compose`.

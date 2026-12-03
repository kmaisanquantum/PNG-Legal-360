# PROGRESS — DeepsLegal360

Last updated: 2026-12-03. Environment: PostgreSQL 16, Node 22, Linux.

This file records what was built, what was run, and what was not verified. Test
output is copied from the actual run, not reconstructed.

## Baseline (Step 0)

| Item | Result |
| --- | --- |
| `npm run build` | PASS, exit 0 |
| `npm test` | PASS, 12 files / 67 tests |
| Migrations from empty schema | PASS (baseline + 9 migrations) |
| `prisma/sql/001_rls.sql` and `002_rls_all.sql` | PASS |
| `GET /api/health` | `{"status":"ok","db":"ok","tenants":77}` at baseline |
| Login "Internal server error" | Fixed: empty optional fields are stripped before validation; server restarted and browser login verified |

Commands:

```bash
npm install
npm run db:setup
npm test
npm run build
curl -s http://127.0.0.1:3000/api/health
```

Baseline fixes in this pass:

- Replaced bare `DROP INDEX "casefile_name_idx"` with `DROP INDEX IF EXISTS`
  in five migrations so a partially applied schema can re-run.
- Regenerated the Prisma client.
- Applied both RLS SQL files.
- Seed fixes: `accountNumberMasked`, relative dates (`daysAgo`/`daysAhead`),
  valid PNG phone numbers (`+675 7xxx xxxx`).
- `public/app.js`: `formObject()` drops empty strings, which fixed the login
  form sending `tenantSlug: ""` and `totp: ""`.
- Added `db:rls` npm script.
- Added `.github/workflows/ci.yml`.
- Fresh-database bootstrap exposed a real RLS bug: `SECURITY DEFINER` lookup
  functions owned by `migrator` returned no rows under `FORCE ROW LEVEL
  SECURITY`. Replaced them with SELECT-only policies keyed to unguessable
  values (`app.user_id`, `app.api_key_hash`, `app.payment_reference`,
  `app.signature_request_id`, `app.impersonation_id`) and added `withUser` /
  `withLookup` transaction helpers. This fixed login, API-key auth, webhook
  processing and impersonation on a clean install.
- Fixed `db:rls` to strip Prisma's `?schema=public`, which `psql` rejects.

## Phase 1 — Core legal practice

Status: **complete and tested**.

Files:

- `src/routes/auth.ts`, `src/lib/auth.ts`, `src/lib/permissions.ts`,
  `src/lib/totp.ts`, `src/lib/crypto.ts`
- `src/routes/clients.ts`, `src/routes/lawyers.ts`, `src/routes/matters.ts`,
  `src/routes/diary.ts`, `src/routes/files.ts`, `src/routes/config.ts`,
  `src/routes/tenant.ts`, `src/routes/audit.ts`
- `prisma/schema.prisma` and migrations for users, sessions, MFA, clients,
  contacts, KYC, matters, parties, tasks, milestones, files, courts, diary
- `public/index.html`, `public/app.js`, `public/styles.css`
- `prisma/seed.mjs`
- `tests/auth.test.ts`, `tests/clients-matters.test.ts`,
  `tests/tenant-isolation.test.ts`

Delivered:

- Email/password auth with Argon2id, server-side sessions, optional TOTP,
  login rate limiting, account lockout and password reset.
- Roles ADMIN, PARTNER, LAWYER, PARALEGAL, FINANCE, CLIENT.
- Central permission matrix plus matter-level access.
- Individuals/organisations, contacts, KYC, conflict checks and overrides,
  communication log, tax-exempt flag.
- Lawyer profiles with effective-dated rates.
- Tenant-configurable matter reference format, case types, parties, opposing
  counsel, assigned lawyers, status, priority, milestones, tasks, notes,
  related matters, closure, and HOURLY/FIXED/RETAINER/PRO_BONO billing.
- Secure per-matter case files and metadata.
- Courts/jurisdictions, hearings, filing and limitation deadlines, adjournments,
  reminders and escalation notifications.
- Responsive sidebar, role dashboards, search, notifications, PNG demo data.

Commands:

```bash
npm test -- tests/auth.test.ts tests/clients-matters.test.ts tests/tenant-isolation.test.ts
npm run build
```

Result: PASS.

## Phase 2 — Billing and trust accounting

Status: **complete and tested**.

Files:

- `src/routes/billing.ts`, `src/routes/trust.ts`, `src/routes/reports.ts`
- `src/lib/money.ts`, `src/services/billing.ts`
- `prisma/schema.prisma`: time entries, disbursements, invoices, invoice lines,
  payments, allocations, retainers, trust accounts, trust ledger entries,
  reconciliations, credit notes
- `tests/billing.test.ts`, `tests/trust.test.ts`
- `public/app.js` billing and trust views

Delivered:

- Time recording, effective-dated rate lookup, fixed fees, non-billable time,
  disbursements and pro bono time.
- Draft → review → approve → issue invoices; immutable numbering; credit notes;
  adjustments; tenant GST with tax-exempt clients; retainers; statements.
- Receipts, payment allocation, offsets against retainers/trust, debtor ageing.
- Segregated trust ledgers, deposits, withdrawals, transfers, append-only
  entries, reversal corrections, maker-checker approval, no negative client
  balance, bank reconciliation with sign-off, trust reports and audit trail.

Commands:

```bash
npm test -- tests/billing.test.ts tests/trust.test.ts tests/reports.test.ts
npm run build
```

Result: PASS.

## Phase 3 — Advanced operations

Status: **complete and tested**.

Files:

- `src/routes/documents.ts`, `src/routes/workflows.ts`, `src/routes/portal.ts`,
  `src/routes/comms.ts`, `src/routes/reports.ts`, `src/lib/storage.ts`
- `public/portal.html`, `public/app.js`, `public/manifest.webmanifest`,
  `public/sw.js`
- `tests/documents.test.ts`, `tests/workflows.test.ts`, `tests/portal.test.ts`,
  `tests/reports.test.ts`

Delivered:

- Matter document repositories, templates with merge fields, versions,
  permissions, metadata, PostgreSQL full-text search, signed URLs, retention.
- Configurable workflows for matter opening/closing, document review and billing
  approval, with task queues and escalation.
- Client portal with separate CLIENT login, optional MFA, own matters, updates,
  invoices, receipts, shared documents, appointment requests and enquiries.
- Internal messaging, client notifications, meeting records, SMTP send/log,
  iCal feed.
- Workload, performance, utilisation, revenue, outstanding, trust, expenses,
  client profitability reports and CSV export.
- PWA with queued time entries and idempotent sync.

Commands:

```bash
npm test -- tests/documents.test.ts tests/workflows.test.ts tests/portal.test.ts tests/reports.test.ts
npm run build
```

Result: PASS.

## Phase 4 — AI and integrations

Status: **complete, with provider stubs** (see Known limitations).

Files:

- `src/routes/ai.ts`, `src/routes/ai/*`, `src/routes/integrations.ts`
- `src/routes/api-keys.ts` (inside `tenant.ts` / `integrations.ts`)
- `tests/ai.test.ts`, `tests/integrations.test.ts`

Delivered:

- Provider adapter (`mock`, `openai`), per-tenant AI switch, summarisation,
  case-file search, chronology, classification, drafting, natural-language
  search.
- Every output labelled "Draft for review by a qualified legal professional",
  cites matter documents, is audit-logged, and needs authorised acceptance
  before saving.
- Retrieval respects tenant and matter permissions.
- E-signature adapter, accounting CSV/generic ledger export, payment gateway
  with HMAC webhook verification, scoped public API with rate limiting and
  OpenAPI docs, court-system stub.

Commands:

```bash
npm test -- tests/ai.test.ts tests/integrations.test.ts
npm run build
```

Result: PASS.

## Phase 5 — Commercial SaaS

Status: **complete and tested**.

Files:

- `src/routes/saas.ts`, `src/routes/platform.ts`
- `public/platform.html`, `public/platform.js`, `public/app.js` onboarding
- `tests/saas.test.ts`
- `scripts/backup.sh`, `scripts/restore.sh`, `scripts/verify-backup.sh`
- `docs/BACKUP.md`

Delivered:

- Onboarding wizard (firm, branches, users, billing defaults, GST), trials.
- Plans with user/matter/storage/AI limits, metering, enforcement, upgrade,
  downgrade, subscription invoices and payment hook.
- Super-admin console: tenants, suspend/reactivate, usage, support tickets,
  consent-based impersonation with audit.
- Platform analytics, tenant export, backup/restore scripts, DR documentation.

Commands:

```bash
npm test -- tests/saas.test.ts
npm run build
```

Result: PASS.

## Full test run (final)

Command:

```bash
set -a && . ./.env && set +a
npm test
```

Output (test summary; structured request logs omitted for length, full log in
the CI run):

```
 RUN  v2.1.9 /workspace/project/PNG-Legal-360

 ✓ tests/ai.test.ts (5 tests)
 ✓ tests/auth.test.ts (7 tests)
 ✓ tests/billing.test.ts (6 tests)
 ✓ tests/clients-matters.test.ts (7 tests)
 ✓ tests/documents.test.ts (4 tests)
 ✓ tests/integrations.test.ts (5 tests)
 ✓ tests/portal.test.ts (4 tests)
 ✓ tests/reports.test.ts (2 tests)
 ✓ tests/saas.test.ts (9 tests)
 ✓ tests/tenant-isolation.test.ts (6 tests)
 ✓ tests/trust.test.ts (8 tests)
 ✓ tests/workflows.test.ts (4 tests)

 Test Files  12 passed (12)
      Tests  67 passed (67)
   Start at  15:42:01
   Duration  16.88s (transform 414ms, setup 0ms, collect 4.13s, tests 10.77s, environment 2ms, prepare 563ms)
```

Exit code: `TEST_EXIT=0`.

### Clean-database re-verification

After the RLS bootstrap fix, a brand-new database (`deepslegal_verify`) was
created, migrated, and given RLS with `SEED_DEMO=false`. The full suite then ran
against it:

```
 ✓ tests/saas.test.ts (9 tests) 834ms
 ✓ tests/trust.test.ts (8 tests) 1319ms
 ✓ tests/billing.test.ts (6 tests) 1139ms
 ✓ tests/clients-matters.test.ts (7 tests) 723ms
 ✓ tests/integrations.test.ts (5 tests) 1233ms
 ✓ tests/auth.test.ts (7 tests) 562ms
 ✓ tests/ai.test.ts (5 tests) 1033ms
 ✓ tests/portal.test.ts (4 tests) 941ms
 ✓ tests/workflows.test.ts (4 tests) 730ms
 ✓ tests/documents.test.ts (4 tests) 662ms
 ✓ tests/reports.test.ts (2 tests) 621ms
 ✓ tests/tenant-isolation.test.ts (6 tests) 302ms

 Test Files  12 passed (12)
      Tests  67 passed (67)
```

Exit code: `TEST_EXIT=0`. The scratch database was dropped afterwards.

### Node 22 deployment check

`@fastify/swagger-ui` pulls `content-disposition@3.1.0`, which declares
`engines.node >=22`. The Dockerfile and CI now use Node 22, and `package.json`
declares `engines.node >=22`.

```
$ node -v
v22.22.0
$ npm ci --no-audit --no-fund
added 169 packages in 4s
CI_EXIT=0
$ npm run build
BUILD_EXIT=0
```

Full suite on Node 22:

```
Test Files  12 passed (12)
     Tests  67 passed (67)
TEST_EXIT=0
```

### Docker image check

Built the production image and ran it with embedded PostgreSQL:

```
$ docker build -t deepslegal360:test .
DOCKER_BUILD_EXIT=0
$ docker run -d --name dl360-test -p 13000:3000 \
    -e EMBEDDED_DB=true -e SEED_DEMO=true ... deepslegal360:test
$ docker ps --filter name=dl360-test --format '{{.Status}}'
Up 20 seconds (healthy)
$ curl http://127.0.0.1:13000/api/health
{"status":"ok","db":"ok","tenants":1}
$ curl -X POST .../api/auth/login ... -w '%{http_code}'
login=200
```

## Build (final)

Command: `npm run build`

Output:

```
✔ Generated Prisma Client (v5.22.0) to ./node_modules/@prisma/client in 347ms
BUILD_EXIT=0
```

## Browser verification

Manual browser checks against the running app and the seeded firm:

| Page | Result |
| --- | --- |
| Login (`meri.kila@kumullegal.pg`, slug `kumul-legal`) | PASS, dashboard loads |
| Dashboard | PASS, 3 open matters, 5 clients, PGK 5,075 outstanding, PGK 28,500 trust |
| Clients | PASS, four demo clients with GST/exempt flags |
| Billing | PASS, invoice list, PGK 15,925 unbilled time, time values render |
| Trust | PASS, PGK 28,500 total, client names in ledger, pending approval |
| Reports | PASS, revenue, workload, profitability, ageing |
| Firm settings | PASS, GST, formats, subscription usage, users, audit |
| Platform console | PASS, token gate renders |

Fix found during browser checks: time entries have no `amountToea` column; the
UI now computes `minutes / 60 * rateToea`. The billing KPI and table show real
values. Trust ledger now shows client names instead of UUIDs.

## Backup and restore verification

```bash
BACKUP_DIR=/tmp/dlbackup sh scripts/backup.sh
sh scripts/verify-backup.sh /tmp/dlbackup/deepslegal-20261202T154055Z.dump
```

```
backup written: /tmp/dlbackup/deepslegal-20261202T154055Z.dump
checksum: de0c640b236b15d725e40bd4e280af42d95590dcf7e23c3db31f447dcdaca84c
/tmp/dlbackup/deepslegal-20261202T154055Z.dump: OK
backup archive is readable: /tmp/dlbackup/deepslegal-20261202T154055Z.dump
```

Restore into a scratch database:

```
77
RESTORE_TEST_OK
```

## Stage 2 — Private law firm suite

Status: **implemented, built and tested in this environment**.

| Area | Status | Evidence |
| --- | --- | --- |
| Audit and baseline | Complete | 13 test files, 81 tests; build passes; RLS coverage test enumerates every tenant table |
| Database foundation | Complete | Migrations `20260109000000_firm_suite`, `20260109000100_firm_suite_fks` and `20260109000200_drop_legacy_casefile_index`; 12 migrations applied; `prisma migrate diff` clean; RLS re-applied |
| Ethical walls | Complete | `MatterEthicalWall`, ADMIN/PARTNER-only API, wall overrides assignment and access, audit rows, UI panel, tests |
| Closure checklists | Complete | Required items block `/close`; complete/reopen API; matter UI; tests |
| Litigation history | Complete | `LitigationEvent` add/list/update; matter UI; tests |
| Attendance | Complete | Daily per-user records with unique day key; own-user enforcement; UI; tests |
| Matter timers | Complete | Start/stop/commit/discard; one running timer per user; commit uses the rate-card time-entry path; UI; tests |
| Document control | Complete | Folders, check-out/check-in, legal hold, retention, optional scanner hook; UI and tests |
| Reports | Complete | WIP report, CSV and dependency-free PDF export; UI buttons; test checks `%PDF-1.4` |
| Platform security | Complete | Super-admin TOTP enrolment, MFA-required sign-in, lockout, setup UI; tests |
| Browser security | Complete | CSP, anti-framing, nosniff, referrer/permissions policy, HSTS in production, cross-origin mutation rejection; tests |
| Backup hardening | Complete | GPG recipient/passphrase encryption, optional storage archive, encrypted restore path; scripts syntax-checked |
| CI hardening | Complete | GitHub Actions runs build, database setup, tests and Docker build/smoke where Docker is available |
| Docs | Complete | API, user guide by role, administrator guide, installation, deployment, backup, roadmap, known limitations and this file |

### What was run

```bash
npm run build
DATABASE_URL='postgresql://app_user:…@127.0.0.1:5432/deepslegal?schema=public' npm test
```

Actual result at the end of this stage:

```
Test Files  13 passed (13)
     Tests  81 passed (81)
```

Build result: `tsc -p tsconfig.build.json` exited 0 and emitted `dist/`.

Additional checks:

```
GET /api/health                 -> 200 {"status":"ok","db":"ok","tenants":718}
GET /                           -> 200, 4257 bytes, CSP + nosniff + DENY headers
GET /app.js                     -> 200, 83289 bytes
npm audit                       -> found 0 vulnerabilities
docker compose config           -> valid with dummy env
```

`@fastify/static` was upgraded from 8.x to 11.x to clear the high-severity
path-traversal advisory in versions <=10.1.1. `vitest`, `vite` and
`@types/node` were upgraded to clear the critical `tinypool` development
advisory; the full `npm audit` now reports zero vulnerabilities.

Docker check after the final change:

```
$ docker build -t deepslegal360:local .
DOCKER_BUILD_EXIT=0   (1.25 GB)
$ docker run -d --name dl360-local -e EMBEDDED_DB=true ... deepslegal360:local
Up 20 seconds (healthy)
$ curl http://127.0.0.1:12001/api/health
{"status":"ok","db":"ok","tenants":0}
$ curl -X POST .../api/platform/auth/login
{"user":{"email":"kmaisan@dspng.tech","name":"Deeps Systems Platform Admin","mfaEnabled":false},"mfaSetupRequired":true}
$ curl -X POST -H 'Origin: https://evil.example' .../api/platform/auth/login
403 {"error":"Cross-origin request blocked","code":"CSRF_ORIGIN"}
```

The entrypoint also correctly refused to start without `ADMIN_TOKEN`; the CI
smoke job now passes it.

### Honest status

- The firm suite is functional against the real PostgreSQL database used here.
- The production image was built and smoke-tested locally with embedded
  PostgreSQL, platform login and cross-origin rejection. It has **not** been
  rolled out to the live Coolify host in this pass; a staging deployment and
  restore drill are still required.
- No real virus scanner, payment provider, e-signature provider, court API, SMTP
  relay or live AI model was connected.
- GST, trust, court and limitation rules remain firm configuration and require
  review by qualified PNG professionals.
- Ethical-wall, legal-hold and retention procedures require firm-principal
  sign-off.

## Complete versus partial

| Area | Complete | Partial / unverified |
| --- | --- | --- |
| Auth | Password, sessions, TOTP, lockout, reset, platform TOTP MFA | Firm-wide MFA enforcement |
| Clients/matters | Full CRUD, conflicts, ethical walls, closure checklist, litigation history, access, diary | Limitation period calculation is manual |
| Billing | Time, attendance, timers, GST, invoices, payments, ageing, WIP | Withholding tax and IRC export |
| Trust | Ledger, maker-checker, reversals, reconciliation | External bank feed |
| Documents | Storage, folders, versions, check-out, legal hold, retention, FTS, signed URLs, scan hook | Scanner not installed or certified; S3 lifecycle |
| Portal | Own-data isolation, documents, enquiries | SMS notifications |
| Reports | Totals, WIP, CSV, PDF | Custom report builder |
| AI | Adapter, review gate, citations, isolation | Live provider quality/cost |
| Payments/e-sign/court | Adapter contracts and webhook verification | Live providers not connected |
| SaaS | Plans, limits, trials, suspension, export | Dunning, proration, overage billing |
| Ops | Docker image smoke-tested, CI, encrypted backup/restore, security headers, docs | Live Coolify rollout; no load/pen test |

## Open issues

1. `prisma migrate deploy` in a scratch database inherited `.env` and connected
   to the main database. Use an isolated working directory or a temporary env
   file when testing migrations against a scratch database. The main database
   migrations and RLS were applied successfully.
2. Background jobs (reminders, escalations, renewals) need an external scheduler
   or a worker process.
3. SMTP delivery, payment, e-signature and live AI providers need staging
   credentials and end-to-end tests.
4. CI now builds and smoke-tests the image. A staging rollout on Coolify and a
   full restore drill are still required before a production release.
5. The demo firm remains seeded in the local database; production must set
   `SEED_DEMO=false` and remove demo users.

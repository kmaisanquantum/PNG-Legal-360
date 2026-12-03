# DeepsLegal360

Multi-tenant legal practice management, billing and trust accounting for Papua
New Guinea law firms. Built by Deeps Systems.

- **Stack:** TypeScript, Fastify 5, Prisma 5, PostgreSQL 16, vanilla HTML/CSS/JS.
- **Isolation:** PostgreSQL row-level security on every tenant table, with a
  non-owner, non-superuser `app_user` role.
- **Money:** integer toea (PGK 1/100). No floating point in the ledger.
- **Audit:** append-only `AuditLog`, enforced by trigger. Every mutation writes
  an entry.
- **Deployment:** Docker Compose, or a single container with embedded
  PostgreSQL. No frontend build step.

> GST rates, trust rules, court rules and limitation periods are tenant
> configuration. They ship with sensible defaults only. A qualified PNG lawyer
> and accountant must validate them before production use.

## Quick start (local)

Requirements: Node 22+, PostgreSQL 16, `psql`, `openssl`.

```bash
cp .env.example .env
# Set POSTGRES_PASSWORD, APP_DB_PASSWORD, ADMIN_TOKEN, SESSION_SECRET
npm install
npm run db:setup       # create app_user, migrate, apply RLS, seed demo
npm run dev            # http://localhost:3000
```

Demo accounts created by the seed (`DemoPass1234!`):

| Role | Email |
| --- | --- |
| ADMIN | `meri.kila@kumullegal.pg` |
| PARTNER | `joseph.kaupa@kumullegal.pg` |
| LAWYER | `jacob.wani@kumullegal.pg` |
| PARALEGAL | `grace.aihi@kumullegal.pg` |
| FINANCE | `lina.tovirika@kumullegal.pg` |
| CLIENT portal | `rebecca.kora@pngcoffee.pg` |

Firm slug: `kumul-legal`. Change or remove these accounts before production.

### Docker Compose

```bash
cp .env.example .env
# Set POSTGRES_PASSWORD, APP_DB_PASSWORD, ADMIN_TOKEN, SESSION_SECRET
docker compose -f docker-compose.yml -f docker-compose.local.yml up --build
# http://localhost:3000
```

The production `docker-compose.yml` uses `expose` only, because Coolify's proxy
routes to container port 3000. See [DEPLOYMENT.md](DEPLOYMENT.md).

## Architecture

```
public/                 vanilla dashboard, client portal, platform console, PWA
src/server.ts           Fastify bootstrap, security headers, rate limit, errors
src/routes/auth.ts      email/password, TOTP, sessions, reset, lockout
src/routes/*.ts         clients, matters, billing, trust, diary, documents,
                        portal, reports, AI, integrations, SaaS, platform
src/lib/tenant-db.ts    Prisma client and withTenant(tenantId, fn)
src/lib/auth.ts         session verification, requireAuth, requirePlatform
src/lib/permissions.ts  role permission matrix and assertPermission
src/lib/access.ts       matter-level access and plan limits
prisma/schema.prisma    full data model
prisma/migrations/      ordered SQL migrations
prisma/sql/001_rls.sql  base RLS, grants, append-only audit trigger
prisma/sql/002_rls_all.sql  RLS for all later tenant tables
prisma/seed.mjs         PNG demo firm, users, clients, matters, bills, trust
tests/                  Vitest integration tests against a real PostgreSQL
scripts/                init-db.sh, entrypoint.sh, backup/restore helpers
```

Two roles keep RLS meaningful:

1. `migrator` owns the schema and runs migrations.
2. `app_user` is non-owner and non-superuser. The API connects as this role.

Every tenant query runs inside a transaction that sets `app.tenant_id`. RLS
filters reads and rejects cross-tenant writes. Tests assert this with a second
tenant. Never grant `app_user` ownership, superuser or `BYPASSRLS`.

## Phases delivered

| Phase | Scope | State |
| --- | --- | --- |
| 0 | Baseline, health check, migrations, RLS, CI | Complete |
| 1 | Auth, clients, KYC, conflicts, ethical walls, matters, closure checklists, litigation history, court diary | Complete |
| 2 | Time, attendance, timers, billing, GST, invoices, payments, trust accounting | Complete |
| 3 | Documents with folders/check-out/legal hold/scan hook, workflows, portal, comms, reports, PWA | Complete |
| 4 | AI assistant adapter, e-sign, accounting export, API keys | Complete with stubs |
| 5 | Onboarding, plans, metering, super-admin, export, backups | Complete |

Details, test output and open issues: [PROGRESS.md](PROGRESS.md).

## Security model

- Argon2id password hashes, server-side sessions, optional TOTP MFA.
- Login rate limit, failed-login lockout, password reset tokens.
- Platform super-admin accounts support TOTP MFA and lockout; the platform
  token is a machine credential, not the only console protection.
- Ethical walls block named users from specific matters, including partners
  and the responsible lawyer.
- CSP, HSTS in production, anti-framing, nosniff and cross-origin mutation
  checks supplement the `SameSite` session cookies.
- Role permission matrix (`ADMIN`, `PARTNER`, `LAWYER`, `PARALEGAL`, `FINANCE`,
  `CLIENT`) plus matter-level access checks for non-admin staff.
- Client users see only their own client record, matters, invoices, receipts,
  shared documents and enquiries.
- Platform console signs in with `PLATFORM_ADMIN_EMAIL` and either
  `PLATFORM_ADMIN_PASSWORD`, the platform admin account password, or
  `PLATFORM_ADMIN_TOKEN`/`ADMIN_TOKEN` when no dedicated password is set. The
  first sign-in prompts for TOTP enrolment; later sign-ins require the code.
  Impersonation requires recorded tenant consent and is audited.
- Uploads are stored outside the web root. Downloads use signed, expiring URLs.
  Documents support folders, versioning, check-out, legal hold, retention and
  an optional `VIRUS_SCAN_CMD` hook that deletes infected uploads.
- Errors return a stable code and message; stack traces stay in server logs.
- Security headers, CORS allowlist, request size limits and rate limiting are
  enabled in `src/server.ts`.

## API

The JSON API is documented in [docs/API.md](docs/API.md). Health check:

```bash
curl -s http://localhost:3000/api/health
# {"status":"ok","db":"ok","tenants":1}
```

Interactive OpenAPI docs are served at `/api/docs` when `NODE_ENV` is not
`production`. Public API clients authenticate with scoped API keys:
`Authorization: Bearer dl360_...`.

## Tests

```bash
npm test          # Vitest, requires a live PostgreSQL and DATABASE_URL
npm run build     # prisma generate + tsc
```

The suite covers authentication, permissions, matter-level access, ethical
walls, closure checklists, litigation history, attendance and timers, tenant
isolation on every new table, conflict checks, invoice/GST rounding, payment
allocation and offsets, ageing, trust invariants, maker-checker, reversals,
document permissions, folders, check-out, legal hold, scan hook, portal
isolation, workflow transitions, report totals and PDF export, AI retrieval
boundaries, webhook signatures, API-key scopes, plan limits, trial expiry,
suspension, impersonation audit and tenant export. Current baseline: 13 files,
81 tests.

GitHub Actions runs the same suite against PostgreSQL 16. See
`.github/workflows/ci.yml`.

## Environment

See [.env.example](.env.example). Required:

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | `app_user` connection string used by the API |
| `MIGRATE_DATABASE_URL` | schema-owner connection used by migrations |
| `POSTGRES_PASSWORD`, `APP_DB_PASSWORD` | Compose role passwords |
| `ADMIN_TOKEN` | bootstrap and legacy platform API credential |
| `SESSION_SECRET` | session cookie signing key, 32+ random characters |
| `PLATFORM_ADMIN_EMAIL` | platform console login; defaults to `kmaisan@dspng.tech` |
| `PLATFORM_ADMIN_PASSWORD` | optional platform console password; if unset, the platform admin account password or `PLATFORM_ADMIN_TOKEN`/`ADMIN_TOKEN` is accepted |

Optional: `PLATFORM_ADMIN_TOKEN`, `PORT`, `LOG_LEVEL`, `APP_URL`,
`TRUSTED_ORIGINS`, `STORAGE_DIR`, `UPLOAD_MAX_BYTES`,
`SIGNED_URL_TTL_SECONDS`, `SESSION_TTL_HOURS`, `VIRUS_SCAN_CMD`, `SMTP_*`,
`AI_*`, `PAYMENT_*`, `ESIGNATURE_*`, `SEED_DEMO`, `TRIAL_DAYS`,
`DEFAULT_GST_RATE_BPS`.

Backups are encrypted when `BACKUP_GPG_RECIPIENT` or
`BACKUP_GPG_PASSPHRASE_FILE` is set. Set `BACKUP_INCLUDE_FILES=true` to archive
`STORAGE_DIR` alongside the database.

Never commit a real `.env`. `.env.example` contains placeholders only.

## Operations

- [Installation guide](docs/INSTALLATION.md) — local, Compose and production.
- [Deployment guide](DEPLOYMENT.md) — Vultr + Coolify, Docker Compose and
  single-container modes.
- [User guide by role](docs/USER_GUIDE.md) — partner, lawyer, paralegal,
  finance, client and platform administrator.
- [Administrator guide](docs/ADMIN_GUIDE.md) — users, security, backups,
  integrations and professional-validation sign-off.
- [Backup and restore](docs/BACKUP.md) — encrypted `pg_dump`, file archives,
  restore, verification, RTO/RPO and disaster recovery.
- [Product roadmap](docs/ROADMAP.md).
- [Known limitations](docs/KNOWN_LIMITATIONS.md).

## Licence and ownership

Proprietary. © Deeps Systems, Papua New Guinea. This is an original
implementation; it contains no Kumulsoft code, branding or UI.

# DeepsLegal360 (Deeps Systems, Papua New Guinea)

Multi-tenant legal practice management and billing SaaS for PNG law firms.

## Status

Phase 1 foundation, made deployable. What exists today:

- Prisma schema for `Tenant`, `User`, `Membership`, `AuditLog`.
- PostgreSQL row-level security (RLS) per tenant and an append-only audit log
  enforced by trigger.
- A Fastify JSON API and a dependency-free web dashboard to exercise it.
- Docker image, Compose stack, idempotent database bootstrap, and a Coolify
  deployment guide.

Not built yet: user authentication and MFA, clients, matters, case files, court
diary, billing, trust accounting, documents, client portal, AI. See
[Roadmap](#roadmap).

> Phase 1 has no user login. The API is gated by a single `ADMIN_TOKEN`. Read
> [Security limitations](DEPLOYMENT.md#11-security-limitations) before storing
> any real data.

## Architecture

```
public/            dashboard (vanilla HTML/CSS/JS, no build step)
src/server.ts      Fastify app, auth hook, static files, error handling
src/routes/api.ts  JSON API
src/lib/           config, constant-time token check, tenant-scoped Prisma
prisma/schema.prisma  data model
prisma/migrations/    baseline migration (generated from the schema)
prisma/sql/001_rls.sql   RLS policies, grants, audit-immutability trigger
scripts/          init-db.sh (role + migrate + RLS + seed), entrypoint.sh
Dockerfile        multi-stage production image
docker-compose.yml  app + PostgreSQL stack used by Coolify
```

Two database roles keep RLS meaningful: `migrator` owns the schema and runs
migrations; `app_user` is a non-owner, non-superuser and is what the API uses.
Every tenant-scoped request runs in a transaction that sets `app.tenant_id`;
RLS filters rows and rejects cross-tenant writes.

## API

All routes except `/api/health` require `Authorization: Bearer <ADMIN_TOKEN>`.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/health` | Liveness plus database check (verifies `app_user` can read `Tenant`) |
| GET | `/api/tenants` | List firms |
| POST | `/api/tenants` | Create a firm (writes a `TENANT_CREATED` audit entry) |
| GET | `/api/tenants/:id` | Firm details and counts |
| GET | `/api/tenants/:id/members` | Members (RLS scoped) |
| POST | `/api/tenants/:id/members` | Add a member (writes a `MEMBER_ADDED` audit entry) |
| GET | `/api/tenants/:id/audit` | Latest 100 audit entries (RLS scoped) |
| POST | `/api/tenants/:id/audit` | Append an audit entry |
| GET | `/api/users` | List users (never returns password hashes) |

Every mutation writes an append-only `AuditLog` entry inside the tenant's RLS
scope; the audit log cannot be updated or deleted (enforced by a trigger).

### Health check

`GET /api/health` returns `200 {"status":"ok","db":"ok","tenants":<n>}` when the
API can connect to PostgreSQL **and** `app_user` can read the `Tenant` table. It
returns `503 {"status":"degraded","db":"unreachable"}` otherwise. The check
deliberately reads a real table rather than `SELECT 1`, so a missing RLS grant
(which would cause `500` on `/api/tenants`) surfaces at the health endpoint and
fails the container health check.

### Errors

Server errors return a generic `{"error":"Internal server error"}` (or
`{"error":"Database error"}` for Prisma query failures) with **no stack trace or
internal detail**. The full error — including the Prisma error code — is logged
server-side at `error` level. Set `LOG_LEVEL=debug` for more detail; never
expose logs publicly.

## Environment variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `ADMIN_TOKEN` | yes | — | Bearer token for all `/api/*` routes except `/api/health`. Generate with `openssl rand -hex 32`. |
| `DATABASE_URL` | yes (unless `EMBEDDED_DB=true`) | — | Connection string for `app_user`, e.g. `postgresql://app_user:pw@db:5432/deepslegal?schema=public`. |
| `MIGRATE_DATABASE_URL` | yes (unless `EMBEDDED_DB=true`) | — | Connection string for `migrator`, used to run migrations and apply RLS. |
| `EMBEDDED_DB` | no | `false` | Set to `true`/`1`/`yes` to run PostgreSQL inside the container. `DATABASE_URL` and `MIGRATE_DATABASE_URL` are then auto-generated. |
| `APP_DB_PASSWORD` | no | auto-generated | Password for `app_user` in embedded mode; stored on the volume if not set. |
| `APP_DB_USER` | no | `app_user` | Non-superuser role the API connects as. |
| `POSTGRES_DB` | no | `deepslegal` | Database name (embedded mode). |
| `PGPORT` | no | `5432` | PostgreSQL port (embedded mode). |
| `PORT` | no | `3000` | HTTP port the API listens on. |
| `HOST` | no | `0.0.0.0` | Bind address. |
| `LOG_LEVEL` | no | `info` | `debug`, `info`, `warn`, `error`. |
| `SEED_DEMO` | no | `false` | Set to `true` to create a demo firm/user on first boot. Idempotent. |

## Run locally with Docker

```bash
cp .env.example .env          # set POSTGRES_PASSWORD, APP_DB_PASSWORD, ADMIN_TOKEN
docker compose -f docker-compose.yml -f docker-compose.local.yml up --build
```

Open <http://localhost:3000> and paste your `ADMIN_TOKEN`.

On first boot the app waits for PostgreSQL, creates `app_user`, applies
migrations and RLS, and (when `SEED_DEMO=true`) creates a demo firm. The
bootstrap is idempotent, so restarts are safe.

Stop with `docker compose down`; add `-v` to delete the database volume.

### Single container with embedded PostgreSQL

For a one-container deployment (including a Coolify **Application** resource),
set `EMBEDDED_DB=true`. PostgreSQL runs inside the container and stores its data
on a volume.

```bash
docker build -t deepslegal360 .
docker run -d --name deepslegal -p 3000:3000 \
  -e ADMIN_TOKEN=change-me \
  -e EMBEDDED_DB=true \
  -e SEED_DEMO=true \
  -v deepslegal-pg:/var/lib/postgresql/data \
  deepslegal360
```

Mount `/var/lib/postgresql/data` or the database is recreated on every
container start. The cluster itself lives in the `/var/lib/postgresql/data/pg`
subdirectory (a mount point that already contains files is rejected by
`initdb`), and the generated `app_user` password is kept in
`/var/lib/postgresql/data/.app_db_password`.

The image starts as root only so it can take ownership of the data volume; the
entrypoint then drops privileges with `gosu` to the unprivileged `node` user
before it initialises PostgreSQL and starts the API. Nothing long-running (the
API, PostgreSQL, or the healthcheck) runs as root. If the volume already exists
and is owned by root — for example one created by an older image — it is
`chown`ed to `node` (uid 1000) on startup automatically, so no manual `chown`
is needed. If you use a bind mount that cannot be `chown`ed, do
`chown -R 1000:1000 <host-dir>` yourself.

Turn off rolling updates when you deploy this way, because a second container
cannot open the same data directory while the first holds its lock. This mode
is convenient for a small firm or an evaluation; the Compose stack keeps the
database separate and is the better production choice.

## Run locally without Docker

Requires Node 20+ and PostgreSQL 16.

```bash
cp .env.example .env          # set the URLs and secrets
npm install
npm run db:generate
npm run db:setup              # role + migrate + RLS + seed (uses MIGRATE_DATABASE_URL)
npm run dev                   # http://localhost:3000
```

`npm run db:setup` expects the database and the `migrator` role to already
exist. Create them with:

```sql
CREATE ROLE migrator LOGIN PASSWORD '...' CREATEDB;
CREATE DATABASE deepslegal OWNER migrator;
```

## Tests

The suite runs real SQL against PostgreSQL; it does not mock the database.

```bash
DATABASE_URL="postgresql://app_user:<password>@localhost:5432/deepslegal" npm test
```

It verifies tenant isolation, rejected cross-tenant writes, the append-only
audit trigger, and tenant-id validation.

## Deploy

See [DEPLOYMENT.md](DEPLOYMENT.md) for a step-by-step Vultr + Coolify runbook
(firewall ports, DNS, secrets, Compose deployment, backups, troubleshooting).

## Roadmap

1. Core legal practice: auth (+MFA), tenancy, clients, lawyers, matters, case
   files, court diary
2. SUCCESS-baseline billing: time, attendance, rates, disbursements,
   draft/final bills, retainers, pro bono, tax-exempt billing, trust accounting,
   receipts, offsets
3. Advanced operations: documents, workflows, client portal, email, calendar,
   reporting
4. AI and integrations: AI assistant, document intelligence, e-signatures, APIs,
   payments
5. Commercial SaaS: subscriptions, onboarding, pricing, usage limits, support,
   analytics

## Design rules

- Money as integer toea; GST, trust and court rules are tenant-configurable and
  need validation by qualified PNG legal and accounting professionals.
- Trust ledgers are append-only; corrections via reversing entries;
  maker-checker approvals.
- AI output is draft only, for review by a lawyer; no invented authorities.
- Original implementation; no Kumulsoft code, branding or UI.

# AGENTS.md — DeepsLegal360

Multi-tenant legal practice management and billing for PNG law firms.
TypeScript + Prisma + PostgreSQL, deployed as Docker Compose on Coolify.

## Commands

| Command | Notes |
| --- | --- |
| `npm install` | Installs app and dev dependencies |
| `npm run dev` | Fastify API on `PORT` (default 3000) via tsx |
| `npm run build` | `prisma generate` + `tsc -p tsconfig.build.json` → `dist/` |
| `npm start` | Runs the compiled server (`dist/server.js`) |
| `npm test` | Vitest; **requires a live PostgreSQL** and `DATABASE_URL` for `app_user` |
| `npm run db:generate` | Regenerate Prisma client |
| `npm run db:setup` | Idempotent: create `app_user`, migrate, apply RLS, seed |
| `npm run db:migrate` | `prisma migrate dev` (development only) |
| `npm run db:rls` | Apply `prisma/sql/001_rls.sql` |

Docker: `docker compose -f docker-compose.yml -f docker-compose.local.yml up --build`
publishes the app on <http://localhost:3000>. Plain `docker-compose.yml` uses
`expose` only, because Coolify's proxy routes to the container port.

## Layout

- `src/server.ts` — Fastify setup: bearer-token hook, static files, error and
  404 handlers, graceful shutdown.
- `src/routes/api.ts` — JSON API. Tenant-scoped routes use `withTenant`.
- `src/lib/tenant-db.ts` — Prisma client plus `withTenant(tenantId, fn)`, which
  opens a transaction and sets `app.tenant_id`.
- `src/lib/config.ts` — reads and validates env (`DATABASE_URL`, `ADMIN_TOKEN`).
- `prisma/schema.prisma` — `Tenant`, `User`, `Membership`, `AuditLog`.
- `prisma/sql/001_rls.sql` — grants, RLS policies, append-only audit trigger.
- `scripts/init-db.sh` — role bootstrap + migrations + RLS + optional seed.
- `scripts/entrypoint.sh` — wait for DB, run init, exec the server.
- `public/` — dashboard served by Fastify; no bundler.

## Invariants and gotchas

- **Prisma blocks must be multiline.** The original schema used one-line blocks
  (`model Tenant { id String ... }`) and Prisma rejected it. Keep fields on
  separate lines.
- **Two roles.** `migrator` owns the schema and runs migrations. The API connects
  as `app_user`, which is non-owner and non-superuser. `FORCE ROW LEVEL SECURITY`
  means even the owner is filtered for data reads/writes, so any data access
  must set `app.tenant_id` inside a transaction.
- **Never grant `app_user` ownership, superuser, or `BYPASSRLS`.** That silently
  disables tenant isolation.
- **`psql` and `pg_isready` reject Prisma's `?schema=public`** with
  `invalid URI query parameter`. Both scripts strip the query string before
  calling them. Prisma itself keeps the parameter.
- **Audit log is append-only.** No UPDATE/DELETE grant and a trigger raises an
  exception. Do not "fix" a failing delete by dropping the trigger.
- **BigInt serialization.** `AuditLog.id` is `BigInt`; API responses convert it
  with `serializeAudit()` before JSON encoding.
- **Two tsconfigs.** `tsconfig.json` (ESNext/Bundler) is for Vitest;
  `tsconfig.build.json` emits CommonJS into `dist/`. The package has no
  `"type": "module"`, so the compiled output must stay CommonJS.
- **`GET /api/tenants` is cross-tenant by design** in Phase 1 and is protected
  only by `ADMIN_TOKEN`. Do not expose it publicly.
- **`EMBEDDED_DB=true` runs PostgreSQL inside the app container.** The cluster
  lives in `$PGDATA` (default `/var/lib/postgresql/data/pg`, a subdirectory so
  `initdb` sees an empty target) and the generated `app_user` password is stored
  in `/var/lib/postgresql/data/.app_db_password`.
- **Root is only a bootstrap step, never a running process.** The image no
  longer sets `USER node`; the entrypoint starts as root solely to `chown` a
  pre-existing, root-owned data volume to `node`, then immediately re-execs
  itself via `gosu node`. PostgreSQL and the API always run as `node`; no
  long-running process (and the healthcheck, which runs `gosu node curl`) runs
  as root. The image installs `gosu` for this.

## Migrations

The baseline migration was generated with:

```bash
npx prisma migrate diff --from-empty --to-schema-datamodel prisma/schema.prisma --script
```

After changing `schema.prisma`, generate a new migration the same way (or with
`prisma migrate dev` against a scratch database) and commit it under
`prisma/migrations/<timestamp>_<name>/migration.sql`. `prisma migrate deploy`
runs on every container boot.

## Testing

Tests hit a real database and assert RLS behaviour (`tests/tenant-isolation.test.ts`).
They need `DATABASE_URL` for `app_user` and will create their own tenants/users.
Run them after `db:setup`:

```bash
DATABASE_URL="postgresql://app_user:<pw>@localhost:5432/deepslegal" npm test
```

## Deployment

`DEPLOYMENT.md` is the Vultr + Coolify runbook with three options: Compose
(recommended), an Application plus a managed PostgreSQL resource, and a single
Application with `EMBEDDED_DB=true`. In all cases assign the domain to port
3000 and run one replica because the entrypoint performs migrations.

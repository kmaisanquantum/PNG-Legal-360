# AGENTS.md — DeepsLegal360

Multi-tenant legal practice management, billing and trust accounting for Papua
New Guinea law firms. TypeScript + Fastify + Prisma + PostgreSQL. Vanilla
HTML/CSS/JS frontend. Deployed with Docker Compose on Coolify.

## Commands

| Command | Notes |
| --- | --- |
| `npm install` | Installs app and dev dependencies |
| `npm run dev` | Fastify API on `PORT` (default 3000) via tsx |
| `npm run build` | `prisma generate` + `tsc -p tsconfig.build.json` → `dist/` |
| `npm start` | Runs `scripts/start.sh`; with `EMBEDDED_DB=true` it delegates to the entrypoint so PostgreSQL, roles and migrations start first |
| `npm test` | Vitest; **requires a live PostgreSQL** and `DATABASE_URL` for `app_user` |
| `npm run db:generate` | Regenerate Prisma client |
| `npm run db:setup` | Idempotent: create roles, migrate, apply RLS, seed |
| `npm run db:seed` | Seed the PNG demo firm (idempotent) |
| `npm run db:migrate` | `prisma migrate dev` (development only) |
| `npm run db:rls` | Apply every `prisma/sql/*.sql` file (strips `?schema=public`) |
| `sh scripts/backup.sh` | Custom-format `pg_dump` + checksum + retention |
| `sh scripts/restore.sh <dump>` | Restore, then re-apply RLS (`RESTORE_CONFIRM=yes`) |

Docker: `docker compose -f docker-compose.yml -f docker-compose.local.yml up --build`
publishes the app on <http://localhost:3000>. Plain `docker-compose.yml` uses
`expose` only, because Coolify's proxy routes to the container port.

## Layout

- `src/server.ts` — Fastify bootstrap: security headers, CORS, rate limit,
  static files, error/404 handlers, graceful shutdown.
- `src/routes/auth.ts` — login, sessions, TOTP, password reset, lockout.
- `src/routes/*.ts` — clients, matters (including ethical walls, closure
  checklists and litigation history), billing (time, attendance, timers),
  trust, diary, documents (folders, check-out, legal hold, scan), portal,
  reports, AI, integrations, SaaS, platform.
- `src/lib/tenant-db.ts` — Prisma client plus `withTenant(tenantId, fn)`.
- `src/lib/auth.ts` — session lookup, `requireAuth`, `requirePlatform`.
- `src/lib/permissions.ts` — role matrix and `assertPermission`.
- `src/lib/access.ts` — matter-level access and plan limits.
- `src/lib/config.ts` — validated environment configuration.
- `src/lib/pdf.ts` — dependency-free PDF table writer for reports.
- `prisma/schema.prisma` — full data model.
- `prisma/sql/001_rls.sql` — base grants, RLS, append-only audit trigger.
- `prisma/sql/002_rls_all.sql` — RLS for later tenant tables.
- `prisma/seed.mjs` — PNG demo firm and relative dates.
- `scripts/init-db.sh` / `scripts/entrypoint.sh` — role bootstrap, migrations,
  RLS, optional seed, then exec the server.
- `public/` — dashboard, client portal, platform console, PWA; no bundler.
- `tests/` — Vitest integration tests against a real database.

## Invariants and gotchas

- **Prisma blocks must be multiline.** Keep fields on separate lines.
- **Two roles.** `migrator` owns the schema and runs migrations. The API connects
  as `app_user`, which is non-owner and non-superuser. `FORCE ROW LEVEL SECURITY`
  means even the owner is filtered, so every tenant query must set
  `app.tenant_id` inside a transaction via `withTenant`.
- **Never grant `app_user` ownership, superuser, or `BYPASSRLS`.** That silently
  disables tenant isolation.
- **`psql` and `pg_isready` reject Prisma's `?schema=public`** with
  `invalid URI query parameter`. Strip the query string before calling them.
- **Audit log is append-only.** No UPDATE/DELETE grant and a trigger raises an
  exception. Do not "fix" a failing delete by dropping the trigger.
- **Browser hardening.** `onSend` adds CSP, anti-framing, nosniff and HSTS in
  production. Mutating requests with an `Origin` header must match `APP_URL` or
  `TRUSTED_ORIGINS`; do not remove the check to make a browser test pass.
- **BigInt serialization.** `AuditLog.id` is `BigInt`; use `serializeAudit()`.
- **Money is integer toea.** Never use floats. GST is basis points from tenant
  settings. Rounding is half-up per line, then summed.
- **Trust entries are append-only.** Corrections use reversals. The creator
  cannot approve their own entry. A client balance can never go negative.
- **Bootstrap lookups use scoped GUCs.** Login resolves memberships through
  `withUser` (`app.user_id`), and API keys, payment references, signature
  requests and impersonation use `withLookup`. Their RLS policies are
  SELECT-only and keyed to the exact unguessable value. Do not reintroduce
  `SECURITY DEFINER` functions owned by `migrator`: under `FORCE ROW LEVEL
  SECURITY` they see no rows.
- **Matter access.** ADMIN sees all; other staff see assigned matters only.
  CLIENT users are scoped to one `clientId`. Ethical walls override every role
  and grant for the named user, including the responsible lawyer and partners.
  Only ADMIN/PARTNER can create or remove a wall; wall creation also removes
  the user's matter assignment and access grant.
- **Closure is gated.** Every `required` `MatterClosureItem` must be complete
  before a matter can close. Do not bypass the check in the route.
- **Timers.** One `RUNNING` timer per user. A stopped timer is committed into a
  normal draft time entry through `createTimeEntry`; it never writes an
  approved or issued record directly.
- **Platform routes are separate.** `/api/platform/*` requires
  `X-Platform-Token` (`PLATFORM_ADMIN_TOKEN` or `ADMIN_TOKEN`). The browser
  console also accepts the platform admin account password or the platform
  token when `PLATFORM_ADMIN_PASSWORD` is unset. Impersonation needs tenant
  consent and writes audit rows.
- **AI output is a draft.** Label it, cite documents in the same matter, and
  require an authorised user to accept before saving.
- **Node 22 is required.** `@fastify/swagger-ui` pulls
  `content-disposition@3.1.0`, whose `engines.node` is `>=22`. Docker and CI
  must stay on Node 22; Node 20 logs `EBADENGINE` and is unsupported.
- **Two tsconfigs.** `tsconfig.json` (ESNext/Bundler) is for Vitest;
  `tsconfig.build.json` emits CommonJS into `dist/`. The package has no
  `"type": "module"`.
- **Documents.** Legal hold blocks deletion even when retention has expired.
  Uploads run `VIRUS_SCAN_CMD` when configured; exit 0 is clean, exit 1 is
  infected. Infected files are deleted before the record is kept.
- **Backups.** `scripts/backup.sh` can encrypt with `BACKUP_GPG_RECIPIENT` or
  `BACKUP_GPG_PASSPHRASE_FILE` and archive `STORAGE_DIR` when
  `BACKUP_INCLUDE_FILES=true`. `scripts/restore.sh` decrypts `.gpg` with the
  passphrase file, then re-applies every RLS script.
- **`EMBEDDED_DB=true` runs PostgreSQL inside the app container.** The cluster
  lives in `$PGDATA` (default `/var/lib/postgresql/data/pg`) and the generated
  `app_user` password is stored in `/var/lib/postgresql/data/.app_db_password`.
- **Root is only a bootstrap step.** The entrypoint `chown`s a root-owned data
  volume, then re-execs via `gosu node`. PostgreSQL and the API run as `node`.

## Migrations

After changing `schema.prisma`, generate a migration with `prisma migrate dev`
against a scratch database, or:

```bash
npx prisma migrate diff --from-empty --to-schema-datamodel prisma/schema.prisma --script
```

Commit it under `prisma/migrations/<timestamp>_<name>/migration.sql`.
`prisma migrate deploy` runs on every container boot.

## Testing

Tests hit a real database and assert RLS behaviour. They need `DATABASE_URL` for
`app_user` and create their own tenants/users. Run after `db:setup`:

```bash
DATABASE_URL="postgresql://app_user:<pw>@localhost:5432/deepslegal" npm test
```

Current baseline: 13 files, 81 tests. Add tests for every permission, tenant
isolation, ethical-wall, closure, timer and money/trust calculation change.

## Docs

- `README.md` — overview, quick start, demo accounts.
- `docs/API.md` — endpoint reference.
- `docs/BACKUP.md` — backup, restore and disaster recovery.
- `docs/KNOWN_LIMITATIONS.md` — verified versus unverified.
- `docs/ROADMAP.md` — product roadmap.
- `PROGRESS.md` — phase-by-phase evidence and test output.
- `DEPLOYMENT.md` — Vultr + Coolify runbook.

## Deployment

`DEPLOYMENT.md` covers three options: Compose (recommended), an Application plus
managed PostgreSQL, and a single Application with `EMBEDDED_DB=true`. Assign the
domain to port 3000 and run one replica because the entrypoint migrates.

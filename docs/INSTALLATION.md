# Installation guide

DeepsLegal360 is a Node 22 application with PostgreSQL 16. It can run on a
single host with embedded PostgreSQL, with Docker Compose, or against a managed
PostgreSQL service.

## Local development

Requirements: Node 22+, PostgreSQL 16, `psql`, `openssl`.

```bash
cp .env.example .env
# Set DATABASE_URL, MIGRATE_DATABASE_URL, SESSION_SECRET and role passwords.
npm install
npm run db:setup
npm run dev
```

`db:setup` creates the `migrator` and `app_user` roles, applies migrations,
applies `prisma/sql/*.sql` RLS policies and optionally seeds the demo firm.

Demo accounts (password `DemoPass1234!`, firm slug `kumul-legal`):

| Role | Email |
| --- | --- |
| ADMIN | `meri.kila@kumullegal.pg` |
| PARTNER | `joseph.kaupa@kumullegal.pg` |
| LAWYER | `jacob.wani@kumullegal.pg` |
| PARALEGAL | `grace.aihi@kumullegal.pg` |
| FINANCE | `lina.tovirika@kumullegal.pg` |
| CLIENT | `rebecca.kora@pngcoffee.pg` |

**Change or remove every demo account before real use.** Set
`SEED_DEMO=false` in production.

## Tests and build

```bash
DATABASE_URL='postgresql://app_user:…@localhost:5432/deepslegal?schema=public' npm test
npm run build
npm start
```

Tests run against a real PostgreSQL database and create their own tenants.
Never weaken RLS or run tests as a superuser to make them pass.

## Docker Compose

```bash
cp .env.example .env
docker compose -f docker-compose.yml -f docker-compose.local.yml up --build
# http://localhost:3000
```

The production compose file uses `expose` only; Coolify or another reverse
proxy routes to port 3000. Run one replica because the entrypoint migrates.

## Embedded PostgreSQL

Set `EMBEDDED_DB=true` to run PostgreSQL inside the application container. The
entrypoint initialises the cluster, creates the roles, migrates, applies RLS,
optionally seeds, then starts the API. Use one replica and persistent storage.
This mode is for small firms; it is not highly available.

## Production checklist

- HTTPS certificate and `APP_URL` set to the public URL.
- `NODE_ENV=production`, strong `SESSION_SECRET`, `PLATFORM_ADMIN_PASSWORD`,
  TOTP enrolled on the platform console.
- `SEED_DEMO=false`; demo accounts removed.
- Encrypted off-site backups with a tested restore.
- `VIRUS_SCAN_CMD` configured or uploads explicitly accepted as unscanned.
- GST, trust, court and limitation rules reviewed and signed off by qualified
  PNG professionals.
- Monitoring on `/api/health`, structured logs shipped off the host, and an
  incident contact list.

# Deploying DeepsLegal360 on Vultr + Coolify

This guide deploys the repository as a two-container stack: a Node/TypeScript API
(which also serves the web dashboard) and PostgreSQL 16, orchestrated by Coolify
on an Ubuntu server at Vultr.

> **Read this first — scope.** The repository is a Phase 1 foundation. What is
> deployable today is: tenancy tables, row-level security (RLS), an append-only
> audit log, a small HTTP API, and a web dashboard to exercise them. There is
> **no user login, no clients, no matters, and no billing engine yet**. Do not
> put real client or trust-account data on this deployment until the roadmap in
> `README.md` lands auth and per-user authorisation. See
> [Security limitations](#security-limitations).

## Architecture

```
Internet → Coolify proxy (Traefik, 80/443)
                │
                ▼
        app  (node:20, port 3000)   ← GET /            dashboard
                │                   ← GET /api/*       JSON API
                │                   ← GET /api/health  liveness
                ▼
        db   (postgres:16, port 5432, volume db-data)
```

Two database roles, by design:

| Role | Used for | Privileges |
| --- | --- | --- |
| `migrator` | Schema owner, runs `prisma migrate deploy`, applies RLS | Owns tables, subject to `FORCE ROW LEVEL SECURITY` for data |
| `app_user` | The running API (`DATABASE_URL`) | Non-owner, non-superuser, RLS-enforced |

On every boot the app container waits for PostgreSQL, creates/updates
`app_user`, applies Prisma migrations, re-applies RLS idempotently, optionally
seeds a demo firm, and then starts the API. The bootstrap is safe to re-run.

## 1. Sizing and prerequisites

Coolify itself needs about 2 vCPU / 2 GB RAM / 10 GB disk. Add room for
PostgreSQL and the app:

- **Recommended:** 2 vCPU, 4 GB RAM, 80 GB SSD, Ubuntu 24.04 LTS.
- **Minimum:** 2 vCPU, 2 GB RAM, 50 GB SSD **plus 2 GB swap**.
- A domain you control (for example `deepslegal.example.pg`).
- The repository hosted somewhere Coolify can clone (GitHub is fine).

## 2. Create the Vultr server

1. Deploy a **Cloud Compute** instance: Ubuntu 24.04 LTS, the size above, in the
   region closest to your users (Sydney or Port Moresby is typical for PNG).
2. Add your SSH key at creation time.
3. Under **Firewall**, create a group and allow inbound:

   | Port | Protocol | Purpose |
   | --- | --- | --- |
   | 22 | TCP | SSH |
   | 80 | TCP | HTTP + Let's Encrypt |
   | 443 | TCP | HTTPS |
   | 8000 | TCP | Coolify dashboard (close after setup, or restrict to your IP) |
   | 6001 | TCP | Coolify real-time updates over direct IP |
   | 6002 | TCP | Coolify web terminal over direct IP |

   Attach the firewall group to the instance. Do **not** expose 5432 or 3000.

4. Enable **Vultr automatic backups** for the instance.

## 3. DNS

Create A records pointing at the server's public IP:

| Name | Value |
| --- | --- |
| `coolify.yourdomain` | server IP |
| `app.yourdomain` | server IP |

Optional wildcard for preview deployments: `*.apps.yourdomain` → server IP.

Wait for DNS to resolve before requesting certificates:

```bash
dig +short app.yourdomain
```

## 4. Install Coolify

SSH in as root (or `sudo -i` first) and run the official installer:

```bash
curl -fsSL https://cdn.coollabs.io/coolify/install.sh | bash
```

Wait for it to finish, then open `http://SERVER_IP:8000`.

**Immediately create the admin account** — the first account becomes root. Then:

- Go to **Settings → Instance** and set the instance domain to
  `https://coolify.yourdomain`, enable HTTPS, and save.
- If the server has only 2 GB RAM, add swap:

  ```bash
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
  ```

- Once `https://coolify.yourdomain` works, close port 8000 in the firewall.
- Back up `/data/coolify/source/.env` (it holds Coolify's own secrets).

## 5. Generate the secrets

Run this on your workstation (not on the server) and store the output in a
password manager:

```bash
openssl rand -hex 32   # POSTGRES_PASSWORD
openssl rand -hex 32   # APP_DB_PASSWORD  (must differ from the above)
openssl rand -hex 32   # ADMIN_TOKEN
```

`ADMIN_TOKEN` is the only gate on the API in Phase 1. Treat it like a password.

## 6. Deploy the stack

### Option A — Docker Compose resource (recommended)

This deploys the app and its database together with either one click.

1. In Coolify: **Project → + New Project** → name it, create a **Production**
   environment.
2. **+ New Resource → Docker Compose**.
3. Choose **Git-based deployment**:
   - Repository: `https://github.com/kmaisanquantum/PNG-Legal-360`
   - Branch: `main`
   - Compose file: `/docker-compose.yml`
   - If the repository is private, connect GitHub under **Settings → Sources**
     first (Coolify GitHub App).
4. Open **Environment Variables** and add (scope: **Runtime**):

   ```
   POSTGRES_PASSWORD = <the first secret>
   APP_DB_PASSWORD  = <the second secret>
   ADMIN_TOKEN      = <the third secret>
   SEED_DEMO        = true
   ```

   Optional: `POSTGRES_USER`, `POSTGRES_DB`, `APP_DB_USER`, `LOG_LEVEL`.
   Do not set `DATABASE_URL` or `MIGRATE_DATABASE_URL`; the Compose file builds
   them from the values above.

5. Set the public domain. Open the **app** service → **Domains** → add
   `https://app.yourdomain`, port `3000`, save. (Alternative: add the runtime
   variable `SERVICE_FQDN_APP_3000 = https://app.yourdomain` if you use a
   wildcard domain.)
6. Click **Deploy**. Watch the deployment logs. A healthy first boot contains:

   ```
   [init-db] applying migrations
   ... All migrations have been successfully applied.
   [init-db] applying row-level security
   [init-db] done
   [entrypoint] starting API on port 3000
   ```

7. Open `https://app.yourdomain`. You should see the access-token screen.

### Option B — Coolify-managed PostgreSQL + application

> **An Application (Dockerfile) resource does not include a database.** If you
> created an *Application* and the deploy fails with
> `missing required environment variables: MIGRATE_DATABASE_URL ...`, either
> add a PostgreSQL resource (this option) or use
> [Option C](#option-c--single-container-with-embedded-postgresql) to run the
> database inside the container.

Use this if you want Coolify to manage the database lifecycle and backups
separately.

1. **+ New Resource → Database → PostgreSQL 16**. Deploy it and note its
   **internal** connection URL (host `postgresql-<id>`, port 5432, database and
   user from the resource).
2. Generate one more secret for the application role:
   ```bash
   openssl rand -hex 32   # APP_DB_PASSWORD
   ```
3. **+ New Resource → Application → Git repository**, same repo and `main`
   branch, build pack **Dockerfile**, Dockerfile `/Dockerfile`, exposed port
   `3000`.
4. Runtime environment variables:

   ```
   DATABASE_URL         = postgresql://app_user:<APP_DB_PASSWORD>@<db-host>:5432/<db>?schema=public
   MIGRATE_DATABASE_URL = <the internal URL Coolify gave you for the database>
   APP_DB_USER          = app_user
   APP_DB_PASSWORD      = <APP_DB_PASSWORD>
   ADMIN_TOKEN          = <ADMIN_TOKEN>
   SEED_DEMO            = true
   ```

   The app's entrypoint creates `app_user` inside the managed database and
   applies RLS. Using the database's superuser for migrations is fine: it is
   used only for DDL, while the API always connects as `app_user`.
5. Set the domain for port `3000`, deploy, and check the logs as in Option A.

### Option C — Single container with embedded PostgreSQL

Use this when you want a single Coolify **Application** resource and no separate
database resource. PostgreSQL runs inside the app container, backed by a volume.
The entrypoint creates the `migrator` and `app_user` roles and applies RLS the
same way as the other options, so tenant isolation still holds.

Trade-offs: simplest to deploy, but the database shares the container with the
app, so restarts affect both and it cannot scale independently. It is a good fit
for a small firm or an evaluation; use Option A for production.

1. Keep (or create) the **Application (Dockerfile)** resource:
   repository `kmaisanquantum/PNG-Legal-360`, branch `main`, Dockerfile
   `/Dockerfile`.
2. Add these **Runtime** environment variables:

   | Name | Value |
   | --- | --- |
   | `ADMIN_TOKEN` | `openssl rand -hex 32` (required) |
   | `EMBEDDED_DB` | `true` (required; `1` and `yes` are accepted too, case-insensitively) |
   | `SEED_DEMO` | `true` (optional) |
   | `APP_DB_PASSWORD` | optional; generated and stored on the volume if omitted |

3. Add **Persistent Storage** as a **volume** mounted at
   `/var/lib/postgresql/data`. Without it the database is recreated on every
   deploy.

   **Volume ownership.** The image starts as root only to take ownership of
   this mount and then drops to the unprivileged `node` user (uid 1000) before
   it initialises PostgreSQL and starts the API, so no long-running process
   runs as root. If the volume already exists and is owned by `root:root` —
   which is what happens when Docker created it while an older image (with no
   `/var/lib/postgresql/data` directory) was running — it is `chown`ed to
   `node` on startup automatically and the deploy recovers by itself. If you
   prefer to start clean instead, **delete and recreate the volume** and let a
   fresh one be initialised (this discards the data on it). A bind mount whose
   host filesystem refuses `chown` cannot be fixed automatically; run
   `chown -R 1000:1000 <host-dir>` once in that case.
4. Turn **off** rolling updates for this resource (**Advanced → Rolling
   Updates**). A rolling deploy starts the new container before stopping the old
   one, and the second PostgreSQL cannot open a data directory that the first
   one still holds locked. With rolling updates off, Coolify stops the old
   container first; expect a few seconds of downtime per deploy.
5. Set the domain to `https://app.yourdomain`, port `3000`.
6. Deploy. On a root-owned volume the first boot logs `fixing ownership of
   /var/lib/postgresql/data -> node (uid 1000)` and `dropping privileges to
   node`, then `initialising embedded PostgreSQL` once, then `[init-db] done`
   and `[entrypoint] starting API on port 3000`. Later boots skip the `chown`
   and the `initdb` and reuse the existing data directory.

The database itself lives in `/var/lib/postgresql/data/pg`, a subdirectory,
because `initdb` refuses a mount point that already contains files. The
generated application password is kept in
`/var/lib/postgresql/data/.app_db_password`. The container healthcheck runs
`gosu node curl /api/health` and allows a 180-second start period, which is
enough for `initdb`, migrations, and the optional seed.

## 7. First login and verification

1. Open `https://app.yourdomain` and paste `ADMIN_TOKEN`.
2. You should see the demo firm, its member, and its audit entries.
3. Verify from any machine:

   ```bash
   curl -s https://app.yourdomain/api/health
   # {"status":"ok","db":"ok"}

   curl -s -o /dev/null -w '%{http_code}\n' https://app.yourdomain/api/tenants
   # 401  (no token)

   curl -s -H "Authorization: Bearer $ADMIN_TOKEN" \
     https://app.yourdomain/api/tenants
   ```

4. If `SEED_DEMO=true`, delete the demo data once you are done exploring (see
   below) and set `SEED_DEMO=false` for the next deployment.

## 8. Turning off the demo seed and demo data

The seed is idempotent: it never duplicates rows. To remove demo data, connect
to the database and delete inside a tenant-scoped transaction:

```bash
# On the server, find the db container
docker ps --format '{{.Names}}' | grep -E 'db-\d+$'
# e.g. png-legal-360-db-1

docker exec -it <db-container> psql -U migrator -d deepslegal
```

```sql
BEGIN;
SELECT set_config('app.tenant_id', (SELECT id::text FROM "Tenant" WHERE slug='demo-law-firm'), true);
DELETE FROM "Membership" WHERE "tenantId" = current_setting('app.tenant_id')::uuid;
-- AuditLog is append-only; the trigger blocks deletes. Drop the trigger only if
-- you really want to erase the demo audit trail, then recreate it.
COMMIT;
DELETE FROM "Tenant" WHERE slug='demo-law-firm';
DELETE FROM "User" WHERE email='demo@deepslegal.pg';
```

Then set `SEED_DEMO=false` in Coolify and redeploy.

## 9. Operations

### Logs

Coolify → your resource → **Logs**. Or on the server:

```bash
docker ps
docker logs -f --tail 200 <app-container>
```

### Deploy a new version

Push to `main`. If you enabled the Git webhook (Coolify does this by default for
GitHub), Coolify deploys automatically. Otherwise click **Redeploy**.

Migrations run on every boot and are idempotent, so a normal redeploy is the
upgrade path.

### Backups

The Compose file mounts a `db-backups` volume at `/backups` in the database
container. Create a **Scheduled Task** in Coolify on the `db` service:

```bash
pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" | gzip > /backups/deepslegal-$(date -Iseconds).sql.gz
find /backups -name '*.sql.gz' -mtime +14 -delete
```

Schedule it daily. This keeps 14 days on the same disk — **not** a real backup
strategy on its own. Also:

- Keep **Vultr automatic backups** enabled (whole-server recovery).
- Sync `/backups` off the server (rclone to S3/Backblaze, or `scp` to another
  machine) so a lost server does not lose the data.

Restore:

```bash
gunzip -c deepslegal-<timestamp>.sql.gz | docker exec -i <db-container> \
  psql -U migrator -d deepslegal
# Then restart the app so the entrypoint re-creates app_user and re-applies RLS.
```

A `pg_dump` of the database does not include roles; the restart handles that.

### Scaling

Run **one** app replica. The entrypoint runs migrations and role bootstrap on
start, so two replicas starting together can race. If you need horizontal
scaling later, move `scripts/init-db.sh` to a separate one-off job and give the
API a plain start command.

## 10. Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| Deployment fails at compose parse | Missing required env var | Set `POSTGRES_PASSWORD`, `APP_DB_PASSWORD`, `ADMIN_TOKEN` |
| `missing required environment variables: MIGRATE_DATABASE_URL ...` | You deployed an **Application (Dockerfile)** resource, which has no database | Add a PostgreSQL resource and set `DATABASE_URL` + `MIGRATE_DATABASE_URL` (Option B), or deploy `docker-compose.yml` as a **Docker Compose** resource (Option A) |
| `initdb: directory ... exists but is not empty` | A stale volume from an older layout | Delete the volume and redeploy; data now lives in `/var/lib/postgresql/data/pg` |
| 503, container exits with `mkdir: cannot create directory '/var/lib/postgresql/data/pg': Permission denied` | The data volume was created root-owned by an older image | Fixed: the entrypoint now `chown`s the volume to `node` and drops privileges. Redeploy on the current image, or delete and recreate the volume |
| `... is not writable by uid 1000` | A bind mount (or read-only volume) that could not be `chown`ed | Docker volumes are re-owned automatically; for a bind mount run `chown -R 1000:1000 <host-dir>` or delete and recreate the volume |
| `Coolify warns the healthcheck needs curl or wget` | Runtime image had no HTTP client | Fixed: the image now installs `curl`; redeploy |
| App restarts with `Missing required environment variable` | A required var is empty | Check all three secrets are set at runtime scope |
| `password authentication failed for user "app_user"` | Role password out of sync | Restart the app; the entrypoint runs `ALTER ROLE` |
| API returns 500 `permission denied for table` | RLS grants not applied | Redeploy; check `[init-db] applying row-level security` in logs |
| 401 on every API call | Token mismatch | Use the exact `ADMIN_TOKEN` value |
| Certificate fails | DNS not pointing at the server, or port 80 blocked | Fix DNS/firewall, then retry HTTPS in Coolify |
| `no space left on device` | Docker images and volumes | `docker system prune -af` and resize the disk |
| Healthcheck failing but app logs look fine | App not listening on 3000 | Confirm `PORT=3000` and the container is `expose`d |

## 11. Security limitations

These are properties of the current code, not deployment mistakes:

- **No user authentication.** Anyone with `ADMIN_TOKEN` has full API access.
- **No per-user authorisation.** The token holder can list every tenant
  (`GET /api/tenants`) and act as any tenant. RLS isolates tenant *data* for
  correctly scoped queries; it does not authenticate the caller.
- **No database TLS.** Traffic between app and database stays on the private
  Docker network. Fine on a single host; revisit if the database moves.
- **Embedded mode puts the database in the app container.** It listens on
  `127.0.0.1` only, but a container compromise reaches both the app and its
  data. Prefer Option A for production.
- **Audit rows are append-only but not tamper-proof** against a database
  superuser.
- **Demo credentials are placeholders** (`passwordHash = "!disabled"`).
- **Not a billing system yet.** No money, tax, trust ledger, or court rules are
  implemented.

Before handling real client data, add authentication and per-request
authorisation (mapping the logged-in user to a `Membership`), rotate
`ADMIN_TOKEN` out entirely, enable database TLS, and have a PNG-qualified
lawyer and accountant validate the trust and tax rules.

## 12. Teardown

In Coolify, delete the resource (this removes containers and the Compose
network). Volumes may be kept for safety; delete `db-data` explicitly only when
you are sure. Then destroy the Vultr instance and remove the DNS records.

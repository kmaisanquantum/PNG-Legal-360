# Backup and disaster recovery

PNGLegal360 stores all firm data in PostgreSQL. Uploaded documents live under
`STORAGE_DIR` (default `./storage` in local use, `/data/storage` in Docker).
Back up both.

## Scripts

| Script | Purpose |
| --- | --- |
| `scripts/backup.sh` | `pg_dump` custom-format archive, optional GPG encryption, optional storage archive, SHA-256 checksum + retention |
| `scripts/verify-backup.sh` | Check the checksum and that `pg_restore` can read it |
| `scripts/restore.sh` | Decrypt if needed, restore an archive, then re-apply RLS grants and policies |

They read `MIGRATE_DATABASE_URL`, the schema-owner connection. The API role
`app_user` cannot dump the whole schema. Never put the URL on the command line
where it lands in shell history.

```bash
export MIGRATE_DATABASE_URL='postgresql://migrator:…@host:5432/pnglegal360'
BACKUP_DIR=/backups sh scripts/backup.sh
sh scripts/verify-backup.sh /backups/pnglegal360-20261202T154055Z.dump
```

`BACKUP_RETENTION_DAYS` defaults to 14.

### Encryption and uploaded files

Set one of these to encrypt every archive:

```bash
export BACKUP_GPG_RECIPIENT='backups@firm.pg'      # public-key encryption
# or
export BACKUP_GPG_PASSPHRASE_FILE=/secure/passphrase  # symmetric AES-256
```

Set `BACKUP_INCLUDE_FILES=true` to archive `STORAGE_DIR` in the same run. The
script writes `pnglegal360-<stamp>.dump.gpg` and `storage-<stamp>.tar.gz.gpg`
with matching `.sha256` files. The plaintext temporary files are removed after
encryption. Restore needs the same passphrase file or an imported private key.

Without encryption, the dump contains client data in plaintext. Do not leave
unencrypted archives on shared or object storage.

## What a backup contains

- Schema, data, indexes, constraints, sequences and RLS policies.
- Not PostgreSQL roles. `migrator` and `app_user` are recreated by
  `scripts/init-db.sh` or the container entrypoint.
- Not uploaded files unless `BACKUP_INCLUDE_FILES=true`. You can also copy
  `STORAGE_DIR` separately:

```bash
tar -C /data -czf /backups/storage-$(date -u +%Y%m%dT%H%M%SZ).tar.gz storage
```

## Restore procedure

1. Provision PostgreSQL 16 and create an empty database.
2. Create the roles and apply migrations and RLS:
   `sh scripts/init-db.sh`.
3. Restore:

```bash
export MIGRATE_DATABASE_URL='postgresql://migrator:…@host:5432/pnglegal360'
RESTORE_CONFIRM=yes sh scripts/restore.sh /backups/pnglegal360-<stamp>.dump
# For an encrypted archive:
RESTORE_CONFIRM=yes BACKUP_GPG_PASSPHRASE_FILE=/secure/passphrase \
  sh scripts/restore.sh /backups/pnglegal360-<stamp>.dump.gpg
```

4. Restore uploaded files into `STORAGE_DIR`.
5. Restart the API. It runs `prisma migrate deploy` and re-applies RLS.
6. Verify:

```bash
curl -s https://app.example.pg/api/health
# {"status":"ok","db":"ok","tenants":<n>}
```

7. Log in as an ADMIN and check counts under Firm settings. Run a report and
   open a matter, an invoice and the trust ledger.
8. Confirm a second tenant cannot see the first tenant's data. The test suite
   does this automatically: `npm test`.

## Tested restore

On 2026-12-02 the backup script produced a 77-tenant archive. The archive
passed `sha256sum -c`, `pg_restore --list`, and a full restore into a scratch
database:

```
backup written: /tmp/dlbackup/pnglegal360-20261202T154055Z.dump
checksum: de0c640b236b15d725e40bd4e280af42d95590dcf7e23c3db31f447dcdaca84c
/tmp/dlbackup/pnglegal360-20261202T154055Z.dump: OK
backup archive is readable: /tmp/dlbackup/pnglegal360-20261202T154055Z.dump
77
RESTORE_TEST_OK
```

## Encrypted backup drill (2026-12-03)

A scratch run with a passphrase file and `BACKUP_INCLUDE_FILES=true` produced:

```
database backup written: /tmp/dlbk/out/pnglegal360-20261203T130416Z.dump.gpg
checksum: 403b3262632262df250731402024566cdca4badb858265303104da885fcf64b3
file backup written: /tmp/dlbk/out/storage-20261203T130416Z.tar.gz.gpg
```

Verification:

```
pnglegal360-20261203T130416Z.dump.gpg: OK
storage-20261203T130416Z.tar.gz.gpg: OK
gpg: AES256.CFB encrypted data
; TOC Entries: 534
RESTORE_LIST_OK
storage/tenant/evidence.txt
STORAGE_OK
```

This proves the encrypt/checksum/decrypt/`pg_restore --list` path. It does not
replace a full restore into a scratch database, which remains a quarterly drill.

## Recovery objectives

| Objective | Default |
| --- | --- |
| RPO (maximum data loss) | 24 hours with nightly backups; 1 hour with WAL archiving |
| RTO (time to restore) | 4 hours for a single-VM Compose deployment; test quarterly |
| Backup retention | 14 daily archives; extend for trust-account records |

Trust-account records may need longer retention under PNG professional rules.
Set `BACKUP_RETENTION_DAYS` and an off-site copy policy with the firm's
accountant.

## Off-site and encryption

- Sync `/backups` to object storage (Backblaze B2, S3, or a second Vultr
  region) with `rclone` or `restic`.
- Encrypt archives at rest with the built-in GPG options, `age`, or
  provider-side encryption.
- Restrict access to the backup bucket. Archives contain client data.
- Keep one copy offline. Ransomware that reaches the app host must not reach
  every backup.

## Disaster recovery runbook

1. Declare the incident and record the start time.
2. Provision a new host from the deployment guide.
3. Restore the latest verified database archive and matching storage archive.
4. Rotate `SESSION_SECRET`, `ADMIN_TOKEN`, database passwords, SMTP and payment
   secrets. Revoke sessions and API keys if compromise is suspected.
5. Run `npm test` against a copy before pointing DNS at the new host.
6. Switch DNS, verify `/api/health`, log in, and check a matter, invoice, trust
   ledger and tenant export.
7. Record the incident, data-loss window and follow-up actions.

## Per-tenant export

A firm ADMIN can download its own data from Firm settings, or call:

```http
GET /api/tenant/export
Authorization: Bearer <session token>
```

PNGLegal360 support can export one tenant with the platform token:

```http
GET /api/platform/tenants/:id/export
X-Platform-Token: <token>
```

Both exports contain only the requested tenant. Tests assert this. Treat an
export as sensitive client data.

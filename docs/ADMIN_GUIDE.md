# PNGLegal360 administrator guide

This guide is for firm ADMIN users and PNGLegal360 platform operators.

> **Professional validation required.** Trust accounting, GST treatment, court
> filing rules and limitation periods are configurable. They are not legal or
> accounting advice. A qualified PNG legal practitioner and a qualified PNG
> accountant must review the configuration and sample transactions before the
> firm relies on them.

## Roles and least privilege

| Role | Typical use |
| --- | --- |
| ADMIN | Firm configuration, users, audit, every matter |
| PARTNER | Legal work, approvals, ethical walls, all matters |
| LAWYER | Assigned matters, time, diary, documents, AI drafts |
| PARALEGAL | Assigned matters, tasks, diary, documents |
| FINANCE | Billing, receipts, trust, reports; no legal edits |
| CLIENT | Own portal data only |

Create users in **Firm settings → Users**. Give the minimum role. Do not share
accounts. Use MFA for every ADMIN, PARTNER and FINANCE account.

## Security checklist

1. Set `SESSION_SECRET` to at least 32 random characters. Rotate it only with a
   planned sign-out of all users.
2. Set `PLATFORM_ADMIN_PASSWORD` and enrol TOTP on the platform console.
3. Keep `ADMIN_TOKEN`/`PLATFORM_ADMIN_TOKEN` out of browsers and rotate it.
4. Put the app behind HTTPS. Production sets HSTS, CSP, anti-framing and
   `nosniff` headers. Mutating requests with a foreign `Origin` are rejected
   unless the origin is in `APP_URL` or `TRUSTED_ORIGINS`.
5. Set `APP_URL` to the public HTTPS URL and list any extra browser origins in
   `TRUSTED_ORIGINS`.
6. Review **Firm settings → Audit** regularly. The audit log is append-only.
7. Set `ONBOARDING_TOKEN` if firm self-registration must be restricted.
8. Run `npm audit` and rebuild the image after dependency updates.

### Platform console will not accept the password

Set `PLATFORM_ADMIN_PASSWORD` in the host environment and restart. A random
`ADMIN_TOKEN` is a machine credential, not a browser password. If the console
shows a lockout, wait 15 minutes. Then enrol TOTP immediately after sign-in.

## Firm configuration

- **GST.** `gstRateBps` is basis points (1000 = 10%). Confirm the correct PNG
  treatment, exemptions and rounding with the firm's accountant. Clients can be
  marked tax exempt.
- **Matter reference and invoice formats.** Configure the prefix and padding.
  Issued invoice numbers cannot be reused.
- **Courts and case types.** Courts, jurisdictions and case types are editable
  configuration. Confirm court names and filing rules with the profession.
- **Branches.** Stored in firm settings. Branch-level trust accounts and
  transfers are a roadmap item, not a current invariant.
- **Retention.** Set `retentionUntil` on documents where the firm has a
  retention policy. Legal hold overrides deletion.
- **Virus scanning.** Set `VIRUS_SCAN_CMD` to a scanner executable. It receives
  the stored file path. Exit 0 is clean, exit 1 is infected; infected files are
  deleted before the document record is kept. Without it, uploads are marked
  `SKIPPED`.

## Trust accounting controls

- Trust accounts are segregated by client in the ledger.
- Entries are append-only. Corrections use a reversal.
- The creator of an entry cannot approve it.
- A client balance cannot go negative at posting.
- Bank reconciliation records statement balance, ledger balance, difference
  and sign-off.
- Export the trust ledger and reconcile it to the bank statement every month.
- Have a qualified PNG trust accountant review the ledger design, sign-off
  authority and reconciliation procedure before go-live.

## Backups and recovery

```bash
export MIGRATE_DATABASE_URL='postgresql://migrator:…@host:5432/pnglegal360'
export BACKUP_GPG_PASSPHRASE_FILE=/secure/backup-passphrase
export BACKUP_INCLUDE_FILES=true
export BACKUP_DIR=/secure/backups
sh scripts/backup.sh
```

This writes an encrypted custom-format `pg_dump`, a checksum and, when enabled,
an encrypted `STORAGE_DIR` archive. Restore with:

```bash
RESTORE_CONFIRM=yes BACKUP_GPG_PASSPHRASE_FILE=/secure/backup-passphrase \
  sh scripts/restore.sh /secure/backups/pnglegal360-….dump.gpg
```

Targets: RPO 24 hours or better, RTO 4 hours for a single-host deployment.
Test a restore into a scratch database at least quarterly. Store backups off
the application host and restrict the passphrase or private key.

## Monitoring and incidents

- `GET /api/health` returns 200 only when a real database read succeeds. A 503
  includes a Prisma code: `P1001` means the database is unreachable; `P2021`
  means the schema or migrations are missing.
- Logs are structured JSON. Authorization and cookie headers are redacted.
- On suspected account compromise: revoke sessions, rotate the password and
  platform token, review the audit log and impersonation history.
- On a database failure: do not grant `app_user` superuser or `BYPASSRLS` to
  recover. Fix the connection or restore the backup.

## Professional sign-off before production

Record the name, date and reference for each review:

- [ ] PNG lawyer: court names, limitation periods, filing deadlines and matter
      closure rules.
- [ ] PNG accountant: GST rate, exemptions, rounding, invoice and credit-note
      treatment, trust ledger and bank reconciliation.
- [ ] Firm principal: trust sign-off authority, maker-checker users, retention
      policy, legal hold procedure and delegation of access.
- [ ] Platform operator: backup restore drill, MFA enrolment, token rotation and
      incident contacts.

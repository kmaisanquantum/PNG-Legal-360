# DeepsLegal360 product roadmap

## Now (shipped)

- Multi-tenant practice management with RLS and append-only audit.
- Email/password auth, optional TOTP, sessions, lockout, password reset.
- Clients, KYC, conflicts, matters, ethical walls, closure checklists,
  litigation history, case files, court diary.
- Time, attendance, matter timers, disbursements, GST invoices, receipts,
  retainers, ageing.
- Segregated trust ledgers, maker-checker, reversals, reconciliation.
- Documents, folders, templates, versions, check-out, legal hold, full-text
  search, signed downloads, optional virus-scan hook.
- Workflows, client portal, messaging, email log, iCal feed.
- Reports, WIP, CSV and dependency-free PDF exports.
- Platform super-admin TOTP MFA, lockout, CSRF origin checks and hardened
  browser security headers.
- AI assistant behind a provider adapter, with review gate and citations.
- E-signature, accounting export, payment and court interfaces.
- Plans, usage limits, trials, super-admin console, tenant export.
- Docker Compose, embedded PostgreSQL mode, CI, encrypted backup and restore
  scripts with optional storage archives.

## Next (0–3 months)

1. **Production integrations.** Replace the e-signature, payment and court
   stubs with a PNG-friendly provider (for example BSP or Kina payment rails and
   a DocuSign-compatible e-signature service). Add provider contract tests.
2. **Background worker.** Move reminders, workflow escalation, subscription
   renewal and usage snapshots to a scheduled worker (BullMQ or a small
   `pg_cron` job) instead of HTTP triggers.
3. **Object storage.** Move uploads from local disk to S3-compatible storage
   with server-side encryption, scanner integration and lifecycle rules.
4. **Withholding tax and IRC-ready exports.** Add configurable withholding tax
   and an export reviewed by a PNG accountant.
5. **Mobile-first portal.** Improve the client portal for low-bandwidth phones
   and add SMS notifications through a PNG gateway.
6. **Backup automation.** Ship a cron container and restore drills in CI.

## Later (3–12 months)

- Multi-branch trust accounts and inter-branch transfers.
- Matter budgeting, phase/task budgets and burn-down.
- Document OCR and searchable scanned PDFs.
- Court e-filing adapter once a PNG court API is available.
- Conflict screening against adverse-party lists and historical matters.
- Advanced AI: chronology extraction across scanned files, clause comparison,
  and drafting templates, still with a human review gate.
- Data residency options for firms that require PNG-hosted infrastructure.
- SSO (SAML/OIDC) for larger firms.
- Mobile apps with offline capture and biometric unlock.
- Per-firm branding, custom domains and report builder.
- Billing usage add-ons and automated dunning.

## Product principles

- Tenant isolation and audit are non-negotiable.
- Money stays integer toea. Tax and trust rules stay configurable.
- AI output is a draft, never an authority, and always cites the matter file.
- Every release must pass the full test suite and the build.
- Legal and accounting defaults are reviewed by qualified PNG professionals.

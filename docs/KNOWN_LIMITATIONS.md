# Known limitations

This list is deliberately explicit. If a capability is not listed as verified,
treat it as unverified in production.

## Verified in this repository

- `npm test` passes against PostgreSQL 16. The suite covers tenant isolation,
  permissions, matter access, invoice/GST maths, payment allocation, trust
  invariants, maker-checker, reversals, portal isolation, document permissions,
  workflows, report totals, AI retrieval boundaries, webhook signatures,
  API-key scopes, plan limits, trial expiry, suspension, impersonation audit
  and tenant export.
- `npm run build` emits CommonJS into `dist/`.
- Migrations and RLS SQL apply from an empty database.
- `GET /api/health` performs a real `SELECT 1`.
- Login, dashboard navigation, client list, billing, trust, reports and firm
  settings were exercised in a browser against the seeded demo firm.
- A database backup was created, checksum-verified, listed with `pg_restore`,
  and restored into a scratch database (77 tenants).

## Not verified or incomplete

### Integrations

- **Payment gateway** is a stub adapter. Checkout and webhook signature
  verification are implemented and tested, but no live bank or card processor
  was contacted. Do not accept real payments until a provider is integrated and
  certified.
- **E-signature** is a stub adapter. Requests, cancellation and signed webhooks
  are implemented; no external e-signature provider was tested.
- **Court-system integration** is an interface with a stub implementation. No
  PNG court system API was available.
- **SMTP email** is implemented with nodemailer and logged. No live SMTP
  provider was configured during testing, so delivery, bounce handling and
  SPF/DKIM alignment are unverified.
- **Accounting export** produces CSV and a generic ledger CSV. It has not been
  validated against a specific PNG accounting package.
- **AI provider**: the default `mock` provider is deterministic and tested. An
  OpenAI-compatible adapter exists but was not tested against a live model.
  Output quality, latency, cost and data-processing terms are unverified.
- **iCal feed** was tested for shape and authentication, not with every calendar
  client.

### Legal, tax and trust rules

- GST defaults (10%, 1000 basis points) are configuration, not legal advice.
  Mixed supplies, zero-rating, exemptions, withholding tax and IRC reporting
  need review by a qualified PNG accountant.
- Trust-account rules are implemented as configurable invariants (no negative
  client balance, maker-checker, reversals, segregation). They have not been
  audited by a PNG legal practitioner or trust accountant.
- Court and limitation deadlines are stored and reminded, but the calculation
  of limitation periods is manual. The system does not determine the correct
  legal period.
- Rounding is half-up per invoice line, then summed. This is documented and
  tested; confirm it matches the firm's accounting policy.

### Security and operations

- Rate limiting is in-process. With more than one API replica, use a shared
  store (Redis) or a gateway.
- Uploads are stored on the local filesystem. There is no virus scanning,
  content disarm, or S3 lifecycle policy yet.
- Audit rows are append-only for the application role, but a database
  superuser can still alter them. Use restricted access and off-site backups.
- No independent penetration test or load test was performed.
- Sessions are server-side rows. There is no device fingerprinting, impossible
  travel detection, or automatic revocation on password change beyond the
  current session.
- Password reset tokens are single-use and hashed, but delivery depends on
  SMTP. Without SMTP, an administrator must deliver the token out of band.
- MFA is optional per user. There is no firm-wide enforcement policy yet.
- The browser dashboard is vanilla JavaScript without a bundler. It has no
  automated browser E2E suite; API tests and manual browser checks cover it.
- PWA offline mode queues time entries in IndexedDB and syncs with a
  `clientRef` idempotency key. Conflict resolution for edited/deleted entries
  is basic.
- Background jobs (reminders, escalations, renewals) run when their HTTP
  endpoints are called. No scheduler ships in the container; wire a cron job or
  external scheduler.

### Commercial

- Subscription payment uses the payment stub. Dunning, proration, tax on
  subscriptions and invoices to firms are basic.
- Plan limits are enforced for users, matters, storage and AI requests. Overage
  billing and soft limits are not implemented.
- Impersonation requires explicit tenant consent, but consent is granted in the
  app, not via a signed document.
- Tenant export is JSON. There is no import/restore-into-another-tenant tool.
- No self-service card capture, coupons, or reseller billing.

### Deployment

- Docker images build multi-stage, but the image was not run end-to-end in this
  environment after the final change. Compose configuration and the entrypoint
  were reviewed; run `docker compose config` and a staging deployment before
  production.
- Embedded PostgreSQL mode is for small firms and single-host deployments. It
  is not highly available.
- No Kubernetes manifests. Coolify/Docker Compose is the supported path.
- No automated failover. Recovery is restore-from-backup, documented in
  [BACKUP.md](BACKUP.md).

## Before production

1. Replace demo users and the demo firm; set `SEED_DEMO=false`.
2. Rotate every secret and remove `ADMIN_TOKEN` from tenant-facing systems.
3. Put the app behind HTTPS with a trusted certificate.
4. Configure off-site encrypted backups and test a restore.
5. Have a PNG lawyer and accountant sign off GST, trust and limitation rules.
6. Integrate and certify a real payment and e-signature provider.
7. Run a penetration test and a load test at expected concurrency.
8. Add a scheduler for reminders, escalations and renewals.

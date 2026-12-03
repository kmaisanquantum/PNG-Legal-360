# PNGLegal360 API

Base URL: `https://<your-host>`. All routes return JSON unless noted.

## Authentication

### Session login

```http
POST /api/auth/login
Content-Type: application/json

{"email":"admin@yourfirm.pg","password":"…","tenantSlug":"your-firm","totp":"123456"}
```

`tenantSlug` and `totp` are optional. A successful login returns a bearer token
and sets an HttpOnly session cookie:

```json
{
  "token": "…",
  "user": {"id":"…","email":"…","name":"…","mfaEnabled":false},
  "tenant": {"id":"…","name":"Your Firm","slug":"your-firm"},
  "role": "ADMIN",
  "memberships": [{"tenantId":"…","role":"ADMIN","tenantName":"…","slug":"…"}]
}
```

Send the token on every request:

```http
Authorization: Bearer <token>
```

Failed logins are rate-limited and lock the account after repeated failures.
Sessions expire after `SESSION_TTL_HOURS` (default 12).

### Platform console

The browser console at `/platform.html` signs in with
`PLATFORM_ADMIN_EMAIL` and `PLATFORM_ADMIN_PASSWORD`, then uses a short-lived
HttpOnly session cookie. When `PLATFORM_ADMIN_PASSWORD` is not configured, the
platform admin account password or `PLATFORM_ADMIN_TOKEN`/`ADMIN_TOKEN` is
accepted instead. Direct API clients can continue to use:

```http
X-Platform-Token: <PLATFORM_ADMIN_TOKEN or ADMIN_TOKEN>
```

The console login allows 10 attempts per IP per 15 minutes. A blocked request
returns `429` with `retryAfter` (seconds) and a message such as
`Too many requests. Try again in 15 minutes.` After 20 failed password attempts
the platform account is locked for 15 minutes.

The first successful sign-in returns `mfaSetupRequired: true`. Set up TOTP with
`POST /api/platform/auth/mfa/setup` and confirm it with
`POST /api/platform/auth/mfa/enable`. Later logins must include `totp`. The
platform token remains available for machine clients but is not the only
protection for the console.

### Public API keys

`/api/v1/*` accepts scoped API keys created in Firm settings:

```http
Authorization: Bearer dl360_<key>
```

Scopes: `matters:read`, `clients:read`, `invoices:read`, `documents:read`,
`time:write`. A key without the required scope receives `403`.

## Errors

```json
{"error":"Human readable message","code":"BAD_REQUEST","details":[]}
```

| Code | HTTP | Meaning |
| --- | --- | --- |
| `UNAUTHORIZED` | 401 | Missing/invalid session or API key |
| `FORBIDDEN` | 403 | Role, matter access, scope or plan limit denied |
| `NOT_FOUND` | 404 | Record absent or outside the tenant |
| `BAD_REQUEST` | 400 | Validation failed |
| `CONFLICT` | 409 | State transition or uniqueness conflict |
| `RATE_LIMITED` | 429 | Too many requests; the body includes `retryAfter` in seconds when known |
| `ACCOUNT_LOCKED` | 423 | Platform account locked after repeated password failures |
| `MFA_REQUIRED` | 401 | Platform password accepted; submit `totp` on the same login request |
| `DATABASE_UNAVAILABLE` | 503 | PostgreSQL is unreachable; the request did not run |
| `INTERNAL` | 500 | Unexpected server error; details are logged, not returned |

Lists accept `limit` and `offset` (default 50, maximum 200). CSV endpoints
accept `format=csv`.

## Health

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/api/health` | none | Liveness and `SELECT 1` database check; a 503 includes a Prisma `code` (for example `P1001` or `P2021`) |
| GET | `/api/docs` | none in non-production | OpenAPI UI |
| GET | `/api/docs/json` | none in non-production | OpenAPI document |

## Auth and profile

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/api/auth/login` | Email/password (+ optional TOTP) |
| POST | `/api/auth/logout` | Revoke current session |
| GET | `/api/auth/me` | Current user, firm, role, permissions |
| POST | `/api/auth/switch-tenant` | Switch active firm membership |
| GET | `/api/auth/sessions` | List active sessions |
| DELETE | `/api/auth/sessions/:id` | Revoke a session |
| POST | `/api/auth/change-password` | Change own password |
| POST | `/api/auth/password/forgot` | Request reset token |
| POST | `/api/auth/password/reset` | Complete reset with token |
| POST | `/api/auth/mfa/setup` | Create TOTP secret and otpauth URL |
| POST | `/api/auth/mfa/enable` | Confirm a TOTP code |
| POST | `/api/auth/mfa/disable` | Disable MFA with password/TOTP |

## Clients

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/clients` | List clients (search, paging) |
| POST | `/api/clients` | Create individual/organisation; runs conflict check |
| GET | `/api/clients/:id` | Client, contacts, KYC, matters |
| PATCH | `/api/clients/:id` | Update client and tax-exempt flag |
| POST | `/api/clients/:id/contacts` | Add contact |
| DELETE | `/api/clients/:id/contacts/:contactId` | Remove contact |
| POST | `/api/clients/:id/kyc` | Record KYC check |
| POST | `/api/clients/:id/communications` | Log call/email/meeting |
| GET | `/api/clients/:id/conflict-check` | Re-run conflict search |
| POST | `/api/clients/:id/portal-user` | Create/link client portal login |
| GET | `/api/conflicts?q=` | Firm-wide conflict search |

Client creation accepts `type` (`INDIVIDUAL`/`ORGANISATION`), `name`,
`tradingName`, `email`, `phone`, `address`, `taxExempt`, `notes`, and an
optional conflict override (`overrideConflict`, `overrideReason`) available to
PARTNER/ADMIN. PNG phone format: `+675 7123 4567`.

## Lawyers and rates

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/lawyers` | Lawyer profiles |
| POST | `/api/lawyers` | Create profile |
| GET | `/api/lawyers/:id` | Profile and rate card |
| PATCH | `/api/lawyers/:id` | Update profile |
| GET | `/api/lawyers/:id/rates` | Effective-dated rates |
| POST | `/api/lawyers/:id/rates` | Add a new effective rate |

Rate lookup uses the latest `effectiveFrom` on or before the work date.

## Matters

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/matters` | List visible matters |
| POST | `/api/matters` | Open a matter; conflict check; plan limit |
| GET | `/api/matters/:id` | Detail with parties, tasks, time, documents |
| PATCH | `/api/matters/:id` | Update matter |
| GET | `/api/matters/:id/access` | Effective access list |
| POST | `/api/matters/:id/lawyers` | Assign lawyer |
| DELETE | `/api/matters/:id/lawyers/:userId` | Unassign lawyer |
| POST | `/api/matters/:id/parties` | Add party/opposing counsel |
| POST | `/api/matters/:id/milestones` | Add milestone |
| PATCH | `/api/milestones/:id` | Complete/update milestone |
| POST | `/api/matters/:id/tasks` | Add task |
| POST | `/api/matters/:id/notes` | Add note |
| POST | `/api/matters/:id/relations` | Link related matter |
| GET/POST | `/api/matters/:id/ethical-walls` | List/create ethical walls (ADMIN/PARTNER) |
| DELETE | `/api/matters/:id/ethical-walls/:userId` | Remove an ethical wall |
| GET/POST | `/api/matters/:id/closure-items` | List/add closure checklist items |
| PATCH | `/api/closure-items/:id` | Complete or reopen a checklist item |
| GET/POST | `/api/matters/:id/litigation` | List/add litigation history |
| PATCH | `/api/litigation/:id` | Update a litigation event |
| POST | `/api/matters/:id/close` | Close with workflow and closure-checklist gate |
| POST | `/api/matters/:id/reopen` | Reopen |
| GET | `/api/matters/:id/conflict-check` | Conflict search |
| GET/POST | `/api/matters/:id/files` | List/upload case files |
| GET | `/api/matters/:id/documents` | Matter document repository |

Matter fields include `reference` (generated from tenant format), `title`,
`clientId`, `caseType`, `status`, `priority`, `billingArrangement`
(`HOURLY`/`FIXED`/`RETAINER`/`PRO_BONO`), `fixedFeeToea`, `openedAt`,
`description`. Non-admin staff see only assigned matters.

An ethical wall blocks the named user from the matter even when they are the
responsible lawyer or have an explicit access grant. Wall creation removes the
user's matter assignment and access grant. Only ADMIN/PARTNER can change a
wall. Closing a matter fails while any `required` closure item is incomplete.

## Case files and documents

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/api/files/signed` | Upload and receive a signed reference |
| GET | `/api/files/:id` | Metadata |
| GET | `/api/files/:id/download` | Download (signed URL) |
| GET | `/api/documents` | List documents (FTS `q`) |
| POST | `/api/documents` | Upload/register a document |
| GET | `/api/documents/:id` | Metadata and versions |
| PATCH | `/api/documents/:id` | Rename/metadata/retention |
| DELETE | `/api/documents/:id` | Soft-delete/retain per policy |
| GET | `/api/documents/:id/download` | Signed download |
| POST | `/api/documents/:id/share` | Grant portal/share access |
| POST | `/api/documents/:id/versions` | Add version |
| GET/POST | `/api/document-folders` | List/create folders (`matterId`, `parentId`) |
| POST | `/api/documents/:id/checkout` | Check a document out for editing |
| POST | `/api/documents/:id/checkin` | Release the check-out |
| POST | `/api/documents/:id/legal-hold` | Set/release legal hold (ADMIN/PARTNER) |
| POST | `/api/documents/:id/scan` | Run the configured virus scanner |
| GET | `/api/document-templates` | List templates |
| POST | `/api/document-templates` | Create template with merge fields |
| POST | `/api/document-templates/:id/generate` | Merge fields into a document |

Downloads use short-lived HMAC-signed URLs (`SIGNED_URL_TTL_SECONDS`). Storage
is outside the web root. Uploads record `virusScanStatus`; if `VIRUS_SCAN_CMD`
is configured the scanner runs before the document is saved and an infected
file is deleted. Legal hold blocks deletion regardless of retention.

## Court diary

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/diary` | List hearings/deadlines (`from`, `to`, `matterId`) |
| POST | `/api/diary` | Create entry |
| PATCH | `/api/diary/:id` | Update |
| DELETE | `/api/diary/:id` | Delete (ADMIN/PARTNER) |
| POST | `/api/diary/:id/adjourn` | Record adjournment and new date |
| GET | `/api/diary/reminders/due` | Due reminders |
| POST | `/api/diary/run-reminders` | Create notifications/escalations |

Courts and jurisdictions are tenant configuration (`/api/config/courts`).
Types: `HEARING`, `FILING_DEADLINE`, `LIMITATION_DEADLINE`, `MEETING`,
`REMINDER`, `OTHER`.

## Time and disbursements

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/time-entries` | List time (`matterId`, `status`, dates) |
| POST | `/api/time-entries` | Record time; rate from lawyer card |
| PATCH | `/api/time-entries/:id` | Edit draft |
| POST | `/api/time-entries/:id/submit` | Submit for approval |
| POST | `/api/time-entries/:id/approve` | Approve |
| POST | `/api/time-entries/:id/write-off` | Write off |
| POST | `/api/time-entries/sync` | Idempotent offline batch (`clientRef`) |
| GET/POST | `/api/disbursements` | List/record disbursement |
| GET/POST | `/api/attendance` | Daily attendance (`date`, `status`, `checkIn`, `checkOut`) |
| PATCH | `/api/attendance/:id` | Update attendance |
| GET/POST | `/api/timers` | List/start a matter timer |
| POST | `/api/timers/:id/stop` | Stop a timer and compute minutes |
| POST | `/api/timers/:id/commit` | Convert a stopped timer into a draft time entry |
| DELETE | `/api/timers/:id` | Discard a timer |

Time entries accept `matterId`, `date`, `minutes`, `activityType`, `narrative`,
`billable`, optional `rateToea` and `clientRef`. Non-billable and pro bono time
is stored but never billed. Offline sync returns per-entry
`CREATED`/`DUPLICATE`/`FAILED`; duplicates are keyed on `clientRef`.

## Invoices, GST and payments

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/invoices` | List invoices |
| POST | `/api/invoices` | Draft from approved unbilled work |
| GET | `/api/invoices/:id` | Invoice with lines and allocations |
| PATCH | `/api/invoices/:id` | Update draft metadata |
| POST | `/api/invoices/:id/lines` | Add fixed-fee/adjustment line |
| DELETE | `/api/invoices/:id/lines/:lineId` | Remove draft line |
| POST | `/api/invoices/:id/submit` | Submit for review |
| POST | `/api/invoices/:id/approve` | Approve (second user) |
| POST | `/api/invoices/:id/issue` | Allocate immutable invoice number |
| POST | `/api/invoices/:id/void` | Void with reason |
| POST | `/api/invoices/:id/credit-note` | Credit note |
| POST | `/api/invoices/:id/offset` | Offset against retainer/trust |
| POST | `/api/payments` | Receipt with allocation |
| GET | `/api/retainers` | Retainer balances |
| POST | `/api/retainers/:id/apply` | Apply retainer to invoice |
| GET | `/api/billing/statements/:clientId` | Client statement |
| GET | `/api/debtors/ageing` | Ageing buckets |

Money is integer toea. GST is computed from the tenant `gstRateBps` unless the
client is tax exempt. Rounding is half-up per line, then summed. Issued invoice
numbers cannot be changed or reused.

## Trust accounting

| Method | Path | Purpose |
| --- | --- | --- |
| GET/POST | `/api/trust/accounts` | List/create trust bank accounts |
| GET | `/api/trust/summary` | Client balances and total |
| GET | `/api/trust/entries` | Ledger |
| POST | `/api/trust/entries` | Deposit/withdrawal (withdrawals pending) |
| POST | `/api/trust/entries/:id/approve` | Maker-checker approval |
| POST | `/api/trust/entries/:id/reject` | Reject |
| POST | `/api/trust/entries/:id/reverse` | Reverse a posted entry |
| GET | `/api/trust/clients/:clientId/ledger` | Client trust ledger |
| POST | `/api/trust/transfers` | Transfer between client ledgers |
| GET/POST | `/api/trust/reconciliations` | Bank reconciliation |
| POST | `/api/trust/reconciliations/:id/signoff` | Sign off reconciliation |

Invariants enforced by the service and database: no negative client balance,
entries are append-only, corrections use reversals, the creator cannot approve
their own entry, and trust funds never mix with firm operating money.

## Portal (CLIENT role)

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/portal/overview` | Client dashboard |
| GET | `/api/portal/matters` | Own matters |
| GET | `/api/portal/matters/:id` | Own matter detail |
| GET | `/api/portal/invoices` | Own invoices |
| GET | `/api/portal/invoices/:id` | Own invoice detail |
| GET | `/api/portal/documents` | Documents shared with the client |
| GET | `/api/portal/documents/:id/download` | Signed download |
| GET/POST | `/api/portal/appointments` | Appointment requests |
| GET/POST | `/api/portal/enquiries` | Enquiries |

A CLIENT login is scoped to one `clientId`; all queries enforce that boundary.

## Communications and calendar

| Method | Path | Purpose |
| --- | --- | --- |
| GET/POST | `/api/messages` | Internal messaging |
| POST | `/api/messages/:id/read` | Mark read |
| GET/POST | `/api/meetings` | Meeting records |
| GET/POST | `/api/appointments` | Appointments |
| GET/POST | `/api/enquiries` | Enquiries (staff view) |
| POST | `/api/emails/send` | Send SMTP email and log it |
| GET | `/api/emails` | Email log |
| GET | `/api/calendar.ics` | iCal feed for the current user |
| GET | `/api/notifications` | Notifications |
| POST | `/api/notifications/:id/read` | Mark one read |
| POST | `/api/notifications/read-all` | Mark all read |

## Workflows

| Method | Path | Purpose |
| --- | --- | --- |
| GET/POST | `/api/workflows/definitions` | Approval/task definitions |
| GET/POST | `/api/workflows/instances` | Start workflow |
| GET | `/api/workflows/instances/:id` | Status and steps |
| POST | `/api/workflows/steps/:id/decide` | Approve/reject a step |
| GET | `/api/workflows/my-queue` | My pending approvals |
| POST | `/api/workflows/run-escalations` | Escalate overdue steps |

Workflows cover matter opening/closing, document review and billing approval.
Transitions are validated; a rejected step stops the instance.

## Reports

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/reports/dashboard` | Role-aware dashboard totals |
| GET | `/api/reports/revenue` | Revenue by month |
| GET | `/api/reports/outstanding` | Outstanding invoices |
| GET | `/api/reports/workload` | Matter/task workload |
| GET | `/api/reports/lawyer-performance` | Minutes, billable value, utilisation |
| GET | `/api/reports/client-profitability` | Client revenue and time value |
| GET | `/api/reports/expenses` | Disbursements/expenses |
| GET | `/api/reports/trust` | Trust balances |
| GET | `/api/reports/wip` | Unbilled approved time plus disbursements by matter |
| GET | `/api/debtors/ageing` | Debtor ageing |

All report endpoints accept `from`/`to` and `format=csv` or `format=pdf` where
applicable. PDF output is generated locally without an external service.

## AI assistant

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/ai/status` | Tenant switch and provider |
| POST | `/api/ai/assist` | Summarise, classify, chronology, draft, search |
| GET | `/api/ai/interactions` | Draft outputs awaiting review |
| POST | `/api/ai/interactions/:id/accept` | Accept and save to a matter |
| POST | `/api/ai/interactions/:id/discard` | Discard |

Every AI output is labelled **"Draft for review by a qualified legal
professional"**, cites document IDs from the same matter, is audit-logged, and
cannot be saved without an authorised user accepting it. Retrieval is scoped by
tenant and matter permissions. Providers: `openai` (OpenAI-compatible) and
`test` (test-only). With no provider configured, AI requests return 503. AI can
also be disabled per tenant.

## Integrations

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/api/integrations/signatures/requests` | Create e-signature request |
| GET | `/api/integrations/signatures` | List requests |
| POST | `/api/integrations/signatures/:id/cancel` | Cancel |
| POST | `/api/integrations/signatures/webhook` | Signed webhook |
| GET | `/api/integrations/accounting/export` | CSV or generic ledger export |
| POST | `/api/integrations/payments/checkout` | Payment intent |
| GET | `/api/integrations/payments/intents` | List intents |
| POST | `/api/integrations/payments/webhook` | Signed webhook |
| GET | `/api/integrations/court/filings` | Court filing interface (stub) |
| POST | `/api/integrations/court/filings/:id/status` | Update filing status (stub) |

Webhooks require `X-Signature-256: sha256=<HMAC-SHA256(body, secret)>`.
Invalid signatures return `401` and are not processed.

## SaaS and platform

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| POST | `/api/onboarding` | optional onboarding token | Create a firm, first ADMIN, plan and trial |
| GET | `/api/plans` | user | Available plans |
| GET | `/api/subscription` | user | Current plan, trial, usage |
| POST | `/api/subscription/change` | ADMIN | Upgrade/downgrade |
| POST | `/api/subscription/cancel` | ADMIN | Cancel |
| GET | `/api/subscription/usage` | user | Metered usage |
| POST | `/api/subscription/usage/snapshot` | ADMIN | Persist usage snapshot |
| GET | `/api/subscription/invoices` | user | Subscription invoices |
| POST | `/api/subscription/invoices` | ADMIN | Create a subscription invoice |
| POST | `/api/subscription/invoices/:id/pay` | ADMIN | Pay via gateway hook |
| POST | `/api/platform/auth/login` | public | Email/password, optional `totp` |
| POST | `/api/platform/auth/mfa/setup` | platform session | Generate TOTP secret |
| POST | `/api/platform/auth/mfa/enable` | platform session | Confirm TOTP |
| POST | `/api/platform/auth/mfa/disable` | platform session | Disable TOTP |
| GET | `/api/platform/analytics` | platform | Platform totals |
| GET | `/api/platform/tenants` | platform | Tenant list |
| POST | `/api/platform/tenants/:id/suspend` | platform | Suspend |
| POST | `/api/platform/tenants/:id/reactivate` | platform | Reactivate |
| GET | `/api/platform/tenants/:id/users` | platform | Tenant users |
| GET | `/api/platform/tenants/:id/export` | platform | Per-tenant export |
| GET | `/api/platform/usage` | platform | Usage |
| GET/POST | `/api/platform/tickets` | platform | Support tickets |
| POST | `/api/platform/impersonation/request` | platform | Request consent |
| POST | `/api/platform/impersonation/:id/start` | platform | Start after consent |
| POST | `/api/platform/impersonation/:id/end` | platform | End session |
| GET | `/api/platform/impersonation` | platform | Session audit |
| POST | `/api/impersonation/:id/consent` | tenant ADMIN | Grant consent |
| GET | `/api/impersonation` | tenant ADMIN | Consent history |

Impersonation cannot start without recorded tenant consent. Every request,
consent, start and end writes an audit entry.

## Public API (`/api/v1`)

| Method | Path | Scope |
| --- | --- | --- |
| GET | `/api/v1/clients` | `clients:read` |
| GET | `/api/v1/matters/:id` | `matters:read` |
| GET | `/api/v1/invoices` | `invoices:read` |
| GET | `/api/v1/documents` | `documents:read` |
| POST | `/api/v1/time-entries` | `time:write` |

API keys are shown once on creation, stored hashed, rate-limited, and scoped to
the tenant that created them.

## Tenant administration

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/config/settings` | Firm settings, branches, GST, formats |
| PATCH | `/api/config/settings` | Update settings (ADMIN) |
| GET/POST | `/api/config/case-types` | Case-type configuration |
| GET/POST | `/api/config/courts` | Courts/jurisdictions |
| GET/POST | `/api/users` | Firm users |
| PATCH | `/api/users/:id` | Update role/status |
| GET | `/api/audit` | Audit log (append-only) |
| GET | `/api/tenant/export` | Full tenant JSON export |
| GET | `/api/search?q=` | Cross-entity search |
| GET/POST | `/api/support/tickets` | Tenant support tickets |
| GET | `/api/api-keys` | API keys |
| POST | `/api/api-keys` | Create key with scopes |
| DELETE | `/api/api-keys/:id` | Revoke key |

## Notes

- GST, trust, court and limitation defaults are configuration. Have a qualified
  PNG legal and accounting professional validate them before production use.
- All mutations are audit-logged. Audit rows cannot be updated or deleted.
- The API never returns stack traces, secrets or password hashes.


## Browser security

Responses include `Content-Security-Policy`, `X-Content-Type-Options`,
`X-Frame-Options: DENY`, `Referrer-Policy`, `Permissions-Policy` and, when
`NODE_ENV=production`, `Strict-Transport-Security`.

Mutating requests that carry an `Origin` header must match `APP_URL` or a
`TRUSTED_ORIGINS` entry. A mismatch returns:

```json
{"error":"Cross-origin request blocked","code":"CSRF_ORIGIN"}
```

This augments the `SameSite` session cookies. Bearer-token and API-key clients
that do not send an `Origin` header are unaffected.

# DeepsLegal360 (Deeps Systems, Papua New Guinea)

Multi-tenant legal practice management and billing SaaS for PNG law firms.

## Status
Phase 1 foundation only: tenancy, roles, audit log, RLS. **Not yet run against a database. Tests are unverified until you run them.**

## Setup
1. `cp .env.example .env` and fill in values (never commit `.env`).
2. Create two Postgres roles: `migrator` (owns tables) and `app_user` (non-superuser, non-owner; RLS is bypassed by superusers/owners).
3. `npm install`
4. `npm run db:migrate` (Prisma creates tables, using MIGRATE_DATABASE_URL)
5. `npm run db:rls` (applies `prisma/sql/001_rls.sql`; run after step 4)
6. `npm test`

## Roadmap
1. Core legal practice: auth (+MFA), tenancy, clients, lawyers, matters, case files, court diary
2. SUCCESS-baseline billing: time, attendance, rates, disbursements, draft/final bills, retainers, pro bono, tax-exempt billing, trust accounting, receipts, offsets
3. Advanced operations: documents, workflows, client portal, email, calendar, reporting
4. AI and integrations: AI assistant, document intelligence, e-signatures, APIs, payments
5. Commercial SaaS: subscriptions, onboarding, pricing, usage limits, support, analytics

## Design rules
- Money as integer toea; GST, trust and court rules are tenant-configurable and need validation by qualified PNG legal and accounting professionals.
- Trust ledgers are append-only; corrections via reversing entries; maker-checker approvals.
- AI output is draft only, for review by a lawyer; no invented authorities.
- Original implementation; no Kumulsoft code, branding or UI.

## Known limitations
No auth, UI, clients, matters or billing yet. No backups or deployment docs yet.

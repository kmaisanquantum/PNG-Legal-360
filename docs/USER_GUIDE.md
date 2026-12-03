# DeepsLegal360 user guide

This guide is for firm staff and clients. It describes the screens and the
rules the application enforces. It is not legal, tax or trust-accounting
advice.

> GST, trust-account rules, court deadlines and limitation periods are firm
> configuration. A qualified PNG lawyer and accountant must review them before
> real use.

## Signing in

1. Open the firm URL and choose **Sign in**.
2. Enter your email, password and firm slug. The slug is shown in the URL or
   supplied by your administrator.
3. If MFA is enabled, enter the six-digit code from your authenticator app.
4. After five failed attempts the account is temporarily locked. Ask an
   administrator if you are locked out.

Use **Firm settings → Security** to enable MFA, review active sessions and
change your password. Sign out on shared devices.

## Partner

Partners see every matter in the firm except matters covered by an ethical
wall. The dashboard shows open matters, tasks, upcoming court dates, trust
balances, outstanding invoices and approvals waiting for a partner.

Key tasks:

- **Open a matter** from **Matters → New matter**. The conflict check runs
  against existing clients, matters and opposing parties. A conflict blocks the
  opening unless a partner records a written override reason.
- **Ethical wall.** On a matter, use **Ethical walls → Create wall**. A wall
  blocks the named user from the matter even if they were the responsible
  lawyer or had an access grant. Removing the wall does not restore the old
  assignment automatically.
- **Access.** Assign lawyers, or grant VIEW/EDIT/MANAGE access to a staff user.
  Non-admin staff see only matters they are assigned to or explicitly granted.
- **Closure checklist.** Add required items, complete them, then close the
  matter. Closing fails while any required item is incomplete.
- **Litigation history.** Record hearings, outcomes and next steps on the
  matter. This is a chronology, not a court filing.
- **Billing approval.** Review draft invoices, adjust lines and approve. The
  person who created an invoice cannot approve it.
- **Trust approval.** A trust entry cannot be approved by the person who
  created it. Trust corrections are reversals, never edits.
- **Reports.** Use **Reports** for revenue, WIP, debtors, workload, lawyer
  performance, client profitability and trust. Export CSV or PDF.

## Lawyer

Lawyers see assigned matters and matters explicitly shared with them, unless an
ethical wall applies.

- **Time.** Record time from the matter or **Billing**. Choose a date, minutes,
  narrative and whether it is billable. The rate card in force on that date is
  used unless a rate is supplied.
- **Timer.** Start a timer on a matter, stop it, then commit it to create a
  draft time entry. Only one timer can run per user.
- **Attendance.** Record daily attendance from **Billing** as present, remote,
  court, leave or absent.
- **Court diary.** Add hearings, filing deadlines, limitation deadlines and
  reminders. Adjourn a hearing from the diary list. The iCal feed is available
  at `/api/calendar.ics`.
- **Documents.** Upload to a matter repository, create folders, add versions,
  check a document out before editing and check it back in. Under legal hold,
  a document cannot be deleted.
- **AI assistant.** AI output is a draft. It is labelled **Draft for review by
  a qualified legal professional**, cites documents in the same matter, and is
  not saved until you accept it. Verify every citation and legal proposition.
- **Offline time.** If the browser goes offline, time entries are queued and
  synced later. A `clientRef` prevents duplicates. Review failed entries.

## Paralegal

Paralegals can maintain tasks, milestones, diary entries, notes, parties,
documents and matter metadata. They cannot approve invoices, approve trust
entries, manage firm settings, or see matters outside their assignments.
Use **Tasks** and the matter task list as the daily work queue.

## Finance

Finance staff can see all matters for billing and trust work but cannot edit
matter legal details.

- **Invoices.** Create a draft from approved unbilled time, disbursements and
  fixed fees. GST is applied unless the client is tax exempt. Issue allocates an
  immutable sequential number.
- **Receipts.** Record a payment and allocate it to one or more issued
  invoices. Allocation cannot exceed the amount received or the invoice
  balance.
- **Ageing.** Review debtor ageing buckets and outstanding invoices.
- **Trust.** Deposits, withdrawals and transfers are append-only. A second user
  approves. A client trust balance can never go negative. Reconcile the bank
  statement and record sign-off.
- **Exports.** Export revenue, expenses, WIP and trust reports as CSV or PDF.
  The accounting export produces a generic ledger format; confirm the mapping
  with the firm's accountant.

## Client portal

Client users sign in through the same login page with the CLIENT role.

Clients see only their own client record, matters, published updates, invoices,
receipts, documents shared with them, appointment requests and enquiries. They
cannot see internal notes, other clients, trust ledgers or firm reports.

Use the portal to:

- review matter progress and shared documents;
- download invoices and receipts;
- request an appointment;
- send an enquiry to the firm.

Payments are a hook. Do not treat a payment as received until finance records
the receipt or the configured gateway confirms it.

## Platform administrator

The platform console at `/platform.html` is for Deeps Systems staff, not firm
users.

- Sign in with the platform email and password. The first sign-in prompts for
  TOTP enrolment; later sign-ins require the code.
- The platform token is a machine credential. It is not a substitute for a
  named super-admin account and MFA.
- Impersonation requires explicit written consent from the tenant
  administrator. Every request, consent, start and end is audited. Record the
  consent reference.
- Suspend a tenant only for a documented security or commercial reason. Users
  are blocked immediately.

## Notifications, search and PWA

The bell shows notifications for assignments, reminders, escalations and
approvals. Global search covers matters, clients and documents the user can
access. The app is installable as a PWA; offline time entries are the only
supported offline write.

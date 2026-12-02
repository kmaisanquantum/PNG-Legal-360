import { PrismaClient } from "@prisma/client";
import argon2 from "argon2";
import { randomUUID, createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const prisma = new PrismaClient();
const DEMO_SLUG = "kumul-legal";
const PASSWORD = process.env.SEED_PASSWORD || "DemoPass1234!";
const daysAgo = (n) => new Date(Date.now() - n * 86400000);
const daysAhead = (n) => new Date(Date.now() + n * 86400000);

async function withTenant(tenantId, fn) {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
    return fn(tx);
  });
}

async function ensurePlan(code, name, priceToea, limits, features) {
  return prisma.subscriptionPlan.upsert({
    where: { code },
    create: { code, name, priceToea, limits, features },
    update: { name, priceToea, limits, features },
  });
}

async function storeText(tenantId, filename, content) {
  const root = path.resolve(process.env.STORAGE_DIR || "./storage");
  const key = `${tenantId}/${randomUUID()}-${filename.replace(/[^a-zA-Z0-9._-]+/g, "_")}`;
  await mkdir(path.resolve(root, tenantId), { recursive: true });
  await writeFile(path.resolve(root, key), content, "utf8");
  return { key, sizeBytes: Buffer.byteLength(content), checksum: createHash("sha256").update(content).digest("hex") };
}

async function main() {
  const existing = await prisma.tenant.findUnique({ where: { slug: DEMO_SLUG } });
  if (existing) {
    console.log(`[seed] ${DEMO_SLUG} already exists (${existing.id}); nothing to do.`);
    return;
  }

  const starter = await ensurePlan("STARTER", "Starter", 50000, { users: 3, matters: 50, storageMb: 1024, aiRequests: 50 }, ["clients", "matters", "billing", "trust", "portal"]);
  await ensurePlan("PROFESSIONAL", "Professional", 150000, { users: 15, matters: 500, storageMb: 10240, aiRequests: 500 }, ["clients", "matters", "billing", "trust", "portal", "documents", "ai", "workflows"]);
  await ensurePlan("ENTERPRISE", "Enterprise", 400000, { users: 100, matters: 5000, storageMb: 102400, aiRequests: 5000 }, ["clients", "matters", "billing", "trust", "portal", "documents", "ai", "workflows", "integrations"]);
  const professional = await prisma.subscriptionPlan.findUnique({ where: { code: "PROFESSIONAL" } });

  const trialEndsAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  const tenant = await prisma.tenant.create({
    data: {
      name: "Kumul Legal Partners",
      slug: DEMO_SLUG,
      plan: "PROFESSIONAL",
      status: "ACTIVE",
      trialEndsAt,
      address: "Level 4, Mogoru Moto Building, Champion Parade, Port Moresby, NCD",
      phone: "+675 3217 7000",
      timezone: "Pacific/Port_Moresby",
      settings: {
        gstRateBps: 1000,
        matterReferenceFormat: "KLP-{YYYY}-{SEQ:4}",
        invoiceNumberFormat: "INV-{YYYY}-{SEQ:5}",
        paymentTermsDays: 14,
        features: { ai: true, portal: true, offline: true },
        trustRules: { requireMakerChecker: true, noNegativeClientBalance: true },
        branches: [
          { name: "Port Moresby (Head Office)", address: "Level 4, Mogoru Moto Building, Champion Parade" },
          { name: "Lae Branch", address: "Top Town, Lae, Morobe Province" },
        ],
      },
    },
  });

  const passwordHash = await argon2.hash(PASSWORD, { type: argon2.argon2id, memoryCost: 19456, timeCost: 2 });
  const people = [
    ["meri.kila@kumullegal.pg", "Meri Kila", "ADMIN", "Managing Partner", "PNG-LSB-1021", 150000],
    ["joseph.kaupa@kumullegal.pg", "Joseph Kaupa", "PARTNER", "Partner — Litigation", "PNG-LSB-1188", 120000],
    ["jacob.wani@kumullegal.pg", "Jacob Wani", "LAWYER", "Senior Associate", "PNG-LSB-2044", 80000],
    ["grace.aihi@kumullegal.pg", "Grace Aihi", "PARALEGAL", "Paralegal", null, 45000],
    ["lina.tovirika@kumullegal.pg", "Lina Tovirika", "FINANCE", "Finance Manager", null, 0],
    ["rebecca.kora@pngcoffee.pg", "Rebecca Kora", "CLIENT", "Client contact", null, 0],
  ];
  const users = {};
  for (const [email, name, role, title, barNumber, rate] of people) {
    let user = await prisma.user.findUnique({ where: { email } });
    if (!user) user = await prisma.user.create({ data: { email, name, passwordHash } });
    users[email.split("@")[0].replaceAll(".", "_")] = { ...user, role, title, barNumber, rate };
  }

  await withTenant(tenant.id, async (tx) => {
    await tx.membership.createMany({
      data: [
        { tenantId: tenant.id, userId: users.meri_kila.id, role: "ADMIN" },
        { tenantId: tenant.id, userId: users.joseph_kaupa.id, role: "PARTNER" },
        { tenantId: tenant.id, userId: users.jacob_wani.id, role: "LAWYER" },
        { tenantId: tenant.id, userId: users.grace_aihi.id, role: "PARALEGAL" },
        { tenantId: tenant.id, userId: users.lina_tovirika.id, role: "FINANCE" },
        { tenantId: tenant.id, userId: users.rebecca_kora.id, role: "CLIENT" },
      ],
    });
    await tx.subscription.create({
      data: { tenantId: tenant.id, planCode: professional.code, status: "TRIAL", trialEndsAt, currentPeriodStart: new Date(), currentPeriodEnd: trialEndsAt },
    });

    const lawyerSpecs = [
      [users.meri_kila, "Managing Partner", "PNG-LSB-1021", ["Commercial", "Constitutional"], 150000],
      [users.joseph_kaupa, "Partner — Litigation", "PNG-LSB-1188", ["Litigation", "Land"], 120000],
      [users.jacob_wani, "Senior Associate", "PNG-LSB-2044", ["Land", "Employment"], 80000],
      [users.grace_aihi, "Paralegal", null, ["Research"], 45000],
    ];
    for (const [user, title, barNumber, specialisations, rate] of lawyerSpecs) {
      const profile = await tx.lawyerProfile.create({
        data: { tenantId: tenant.id, userId: user.id, title, barNumber, specialisations, admissionDate: new Date("2014-03-01"), bio: `${user.name} practises in Papua New Guinea.` },
      });
      await tx.rateCard.create({ data: { tenantId: tenant.id, lawyerId: profile.id, activityType: "GENERAL", hourlyRateToea: rate, effectiveFrom: new Date("2025-01-01") } });
    }

    const caseTypes = {};
    for (const [name, code] of [["Civil Litigation", "CIVIL"], ["Criminal Defence", "CRIMINAL"], ["Commercial and Corporate", "COMMERCIAL"], ["Land and Customary Title", "LAND"], ["Family Law", "FAMILY"], ["Employment Law", "EMPLOYMENT"], ["Constitutional and Human Rights", "CONSTITUTIONAL"]]) {
      caseTypes[code] = await tx.caseType.create({ data: { tenantId: tenant.id, name, code } });
    }
    const courts = {};
    for (const [name, jurisdiction] of [["Supreme Court of Papua New Guinea", "National"], ["National Court of Justice — Waigani", "National Capital District"], ["National Court of Justice — Lae", "Morobe"], ["District Court — Port Moresby", "National Capital District"]]) {
      courts[name] = await tx.court.create({ data: { tenantId: tenant.id, name, jurisdiction } });
    }

    const coffee = await tx.client.create({
      data: {
        tenantId: tenant.id, type: "ORGANISATION", name: "PNG Coffee Growers Ltd", tradingName: "PNG Coffee",
        email: "legal@pngcoffee.pg", phone: "+675 7321 1188", address: "Goroka, Eastern Highlands Province",
        kycStatus: "VERIFIED", createdBy: users.meri_kila.id,
        contacts: { create: [{ tenantId: tenant.id, name: "Rebecca Kora", role: "General Counsel", email: "rebecca.kora@pngcoffee.pg", phone: "+675 7321 1190", isPrimary: true }] },
        kycRecords: { create: [{ tenantId: tenant.id, documentType: "IPA Certificate", reference: "IPA-1-23456", status: "VERIFIED", verifiedBy: users.meri_kila.id, verifiedAt: new Date() }] },
      },
    });
    const tari = await tx.client.create({
      data: {
        tenantId: tenant.id, type: "ORGANISATION", name: "Tari Landowners Association",
        email: "chair@tarilandowners.pg", phone: "+675 7459 0210", address: "Tari, Hela Province",
        kycStatus: "VERIFIED", createdBy: users.joseph_kaupa.id,
        contacts: { create: [{ tenantId: tenant.id, name: "Peter Hami", role: "Chairman", email: "chair@tarilandowners.pg", phone: "+675 7459 0220", isPrimary: true }] },
        kycRecords: { create: [{ tenantId: tenant.id, documentType: "Association certificate", reference: "IPA-2-77881", status: "VERIFIED", verifiedBy: users.joseph_kaupa.id, verifiedAt: new Date() }] },
      },
    });
    const kora = await tx.client.create({
      data: {
        tenantId: tenant.id, type: "INDIVIDUAL", name: "Michael Kora",
        email: "michael.kora@gmail.com", phone: "+675 3214 4770", address: "Section 12, Lot 45, Gerehu, Port Moresby",
        taxExempt: true, kycStatus: "VERIFIED", createdBy: users.jacob_wani.id,
        kycRecords: { create: [{ tenantId: tenant.id, documentType: "PNG Passport", reference: "E1234567", status: "VERIFIED", verifiedBy: users.jacob_wani.id, verifiedAt: new Date() }] },
      },
    });
    const gulf = await tx.client.create({
      data: {
        tenantId: tenant.id, type: "ORGANISATION", name: "Gulf Shipping Services Ltd",
        email: "admin@gulfshipping.pg", phone: "+675 4723 3000", address: "Voco Point, Lae, Morobe Province",
        kycStatus: "PENDING", createdBy: users.joseph_kaupa.id,
        contacts: { create: [{ tenantId: tenant.id, name: "Anna Wari", role: "Operations Manager", email: "anna.wari@gulfshipping.pg", phone: "+675 4723 3010", isPrimary: true }] },
      },
    });
    await tx.clientPortalLink.create({ data: { tenantId: tenant.id, clientId: coffee.id, userId: users.rebecca_kora.id } });

    const matter1 = await tx.matter.create({
      data: {
        tenantId: tenant.id, reference: "KLP-2026-0001", clientId: tari.id,
        title: "Customary land title dispute — Tari",
        description: "Claim over customary land at Tari, Hela Province, following alienation of land for a road project.",
        caseTypeId: caseTypes.LAND.id, status: "OPEN", priority: "HIGH", billingArrangement: "HOURLY",
        courtId: courts["National Court of Justice — Waigani"].id, jurisdiction: "Hela Province",
        opposingParty: "Hela Development Corporation", opposingCounsel: "Kandiu Lawyers",
        responsibleLawyerId: users.jacob_wani.id, openedAt: daysAgo(150), createdBy: users.joseph_kaupa.id,
        parties: { create: [
          { tenantId: tenant.id, name: "Tari Landowners Association", role: "CLIENT" },
          { tenantId: tenant.id, name: "Hela Development Corporation", role: "OPPOSING_PARTY" },
          { tenantId: tenant.id, name: "Kandiu Lawyers", role: "OPPOSING_COUNSEL" },
        ] },
      },
    });
    const matter2 = await tx.matter.create({
      data: {
        tenantId: tenant.id, reference: "KLP-2026-0002", clientId: coffee.id,
        title: "Coffee supply and offtake agreement",
        description: "Review and negotiation of a three-year coffee offtake agreement for highlands smallholders.",
        caseTypeId: caseTypes.COMMERCIAL.id, status: "OPEN", priority: "NORMAL", billingArrangement: "FIXED",
        fixedFeeToea: 7500000, responsibleLawyerId: users.meri_kila.id, openedAt: daysAgo(120), createdBy: users.meri_kila.id,
        parties: { create: [{ tenantId: tenant.id, name: "Highlands Trading Ltd", role: "OPPOSING_PARTY" }] },
      },
    });
    const matter3 = await tx.matter.create({
      data: {
        tenantId: tenant.id, reference: "KLP-2026-0003", clientId: gulf.id,
        title: "Wrongful dismissal — port operations",
        description: "Unfair dismissal claim by a stevedoring supervisor at Voco Point.",
        caseTypeId: caseTypes.EMPLOYMENT.id, status: "OPEN", priority: "URGENT", billingArrangement: "HOURLY",
        courtId: courts["National Court of Justice — Lae"].id, opposingParty: "PNG Ports Corporation",
        responsibleLawyerId: users.joseph_kaupa.id, openedAt: daysAgo(100), createdBy: users.joseph_kaupa.id,
      },
    });
    const matter4 = await tx.matter.create({
      data: {
        tenantId: tenant.id, reference: "KLP-2026-0004", clientId: kora.id,
        title: "Constitutional challenge — provincial levy",
        description: "Pro bono challenge to a provincial revenue levy affecting small traders.",
        caseTypeId: caseTypes.CONSTITUTIONAL.id, status: "DRAFT", priority: "NORMAL", billingArrangement: "PRO_BONO",
        responsibleLawyerId: users.meri_kila.id, createdBy: users.meri_kila.id,
      },
    });
    for (const [matter, lawyer] of [[matter1, users.jacob_wani], [matter2, users.meri_kila], [matter3, users.joseph_kaupa], [matter4, users.meri_kila]]) {
      await tx.matterLawyer.create({ data: { tenantId: tenant.id, matterId: matter.id, userId: lawyer.id, role: "RESPONSIBLE" } });
    }
    await tx.matterLawyer.create({ data: { tenantId: tenant.id, matterId: matter1.id, userId: users.grace_aihi.id, role: "ASSISTANT" } });

    await tx.matterTask.createMany({
      data: [
        { tenantId: tenant.id, matterId: matter1.id, title: "File statement of claim", assigneeId: users.jacob_wani.id, dueAt: daysAhead(7), priority: "HIGH", createdBy: users.joseph_kaupa.id },
        { tenantId: tenant.id, matterId: matter1.id, title: "Interview clan witnesses", assigneeId: users.grace_aihi.id, dueAt: daysAhead(10), priority: "NORMAL", createdBy: users.jacob_wani.id },
        { tenantId: tenant.id, matterId: matter2.id, title: "Prepare first draft offtake agreement", assigneeId: users.meri_kila.id, dueAt: daysAgo(9), priority: "HIGH", createdBy: users.meri_kila.id },
        { tenantId: tenant.id, matterId: matter3.id, title: "Obtain employment records", assigneeId: users.joseph_kaupa.id, dueAt: daysAgo(3), priority: "URGENT", createdBy: users.joseph_kaupa.id },
      ],
    });
    await tx.matterNote.createMany({
      data: [
        { tenantId: tenant.id, matterId: matter1.id, body: "Client provided copies of the 1998 clan agreement. Originals to be inspected at Tari.", visibility: "INTERNAL", createdBy: users.jacob_wani.id },
        { tenantId: tenant.id, matterId: matter1.id, body: "Court directed parties to attend mediation at Waigani on 14 April 2026.", visibility: "CLIENT", createdBy: users.jacob_wani.id },
        { tenantId: tenant.id, matterId: matter2.id, body: "Board approved the commercial terms subject to a 30-day due diligence period.", visibility: "CLIENT", createdBy: users.meri_kila.id },
      ],
    });
    await tx.courtDiaryEntry.createMany({
      data: [
        { tenantId: tenant.id, matterId: matter1.id, courtId: courts["National Court of Justice — Waigani"].id, type: "HEARING", title: "Directions hearing — Tari land dispute", scheduledAt: daysAhead(14), location: "Waigani Court House, Court 3", reminderAt: daysAhead(12), createdBy: users.jacob_wani.id },
        { tenantId: tenant.id, matterId: matter1.id, courtId: courts["National Court of Justice — Waigani"].id, type: "FILING_DEADLINE", title: "File statement of claim", scheduledAt: daysAhead(7), reminderAt: daysAhead(5), createdBy: users.jacob_wani.id },
        { tenantId: tenant.id, matterId: matter3.id, courtId: courts["National Court of Justice — Lae"].id, type: "HEARING", title: "Mention — wrongful dismissal", scheduledAt: daysAhead(21), location: "Lae Court House", createdBy: users.joseph_kaupa.id },
        { tenantId: tenant.id, matterId: matter1.id, type: "LIMITATION_DEADLINE", title: "Limitation date — land claim", scheduledAt: daysAhead(120), createdBy: users.jacob_wani.id },
      ],
    });

    const timeRows = [
      [matter1, users.jacob_wani, 180, "Attendance on client and review of clan agreement", 80000, "APPROVED"],
      [matter1, users.jacob_wani, 120, "Drafting statement of claim", 80000, "APPROVED"],
      [matter1, users.grace_aihi, 90, "Chronology of events from witness statements", 45000, "APPROVED"],
      [matter1, users.jacob_wani, 60, "Further research on customary title", 80000, "DRAFT"],
      [matter2, users.meri_kila, 240, "Negotiation meeting with Highlands Trading Ltd", 150000, "APPROVED"],
      [matter2, users.meri_kila, 90, "Review offtake agreement draft", 150000, "APPROVED"],
      [matter3, users.joseph_kaupa, 150, "Conference with client and review of employment file", 120000, "APPROVED"],
      [matter4, users.meri_kila, 300, "Pro bono research and drafting", 0, "APPROVED"],
    ];
    for (const [matter, lawyer, minutes, narrative, rate, status] of timeRows) {
      await tx.timeEntry.create({
        data: {
          tenantId: tenant.id, matterId: matter.id, lawyerId: lawyer.id, date: new Date(),
          minutes, activityType: "GENERAL", narrative, rateToea: rate,

          billable: matter.id !== matter4.id, status, createdBy: lawyer.id,
        },
      });
    }
    await tx.disbursement.createMany({
      data: [
        { tenantId: tenant.id, matterId: matter1.id, date: daysAgo(11), description: "Court filing fee", amountToea: 50000, createdBy: users.lina_tovirika.id },
        { tenantId: tenant.id, matterId: matter3.id, date: daysAgo(10), description: "Court filing fee — Lae", amountToea: 25000, createdBy: users.lina_tovirika.id },
      ],
    });

    const invoice2 = await tx.invoice.create({
      data: {
        tenantId: tenant.id, matterId: matter2.id, clientId: coffee.id, number: "INV-2026-00001",
        type: "INVOICE", status: "ISSUED", issueDate: daysAgo(1), dueDate: daysAhead(5),
        subtotalToea: 825000, gstToea: 82500, totalToea: 907500, amountPaidToea: 400000, gstRate: 1000,
        createdBy: users.lina_tovirika.id, approvedBy: users.meri_kila.id, approvedAt: daysAgo(2),
      },
    });
    await tx.invoiceLine.createMany({
      data: [
        { tenantId: tenant.id, invoiceId: invoice2.id, lineType: "TIME", description: "Negotiation meeting with Highlands Trading Ltd", quantity: 240, unitPriceToea: 2500, amountToea: 600000, gstToea: 60000 },
        { tenantId: tenant.id, invoiceId: invoice2.id, lineType: "TIME", description: "Review offtake agreement draft", quantity: 90, unitPriceToea: 2500, amountToea: 225000, gstToea: 22500 },
      ],
    });
    await tx.payment.create({
      data: {
        tenantId: tenant.id, clientId: coffee.id, amountToea: 400000, method: "BANK_TRANSFER", source: "CLIENT",
        receivedAt: daysAgo(0), reference: "BSP-20260312-001", createdBy: users.lina_tovirika.id,
        allocations: { create: [{ tenantId: tenant.id, invoiceId: invoice2.id, amountToea: 400000 }] },
      },
    });

    const invoice1 = await tx.invoice.create({
      data: {
        tenantId: tenant.id, matterId: matter1.id, clientId: tari.id, number: "INV-2026-00002",
        type: "INVOICE", status: "DRAFT", subtotalToea: 390000, gstToea: 39000, totalToea: 429000,
        gstRate: 1000, createdBy: users.lina_tovirika.id,
      },
    });
    await tx.invoiceLine.createMany({
      data: [
        { tenantId: tenant.id, invoiceId: invoice1.id, lineType: "TIME", description: "Attendance on client and review of clan agreement", quantity: 180, unitPriceToea: 1333, amountToea: 240000, gstToea: 24000 },
        { tenantId: tenant.id, invoiceId: invoice1.id, lineType: "TIME", description: "Drafting statement of claim", quantity: 120, unitPriceToea: 1250, amountToea: 150000, gstToea: 15000 },
      ],
    });

    const trust = await tx.trustAccount.create({
      data: { tenantId: tenant.id, name: "Client Trust Account — BSP", bankName: "Bank South Pacific", accountNumberMasked: "**** 6789", openingBalanceToea: 0 },
    });
    for (const [clientId, matterId, type, amount, direction, status, description] of [
      [tari.id, matter1.id, "DEPOSIT", 2000000, 1, "POSTED", "Initial trust deposit — Tari land dispute"],
      [coffee.id, matter2.id, "DEPOSIT", 1000000, 1, "POSTED", "Retainer deposit — coffee offtake"],
      [tari.id, matter1.id, "WITHDRAWAL", 150000, -1, "POSTED", "Payment of filing fees from trust"],
      [tari.id, matter1.id, "WITHDRAWAL", 50000, -1, "PENDING", "Proposed withdrawal for counsel fees"],
    ]) {
      await tx.trustLedgerEntry.create({
        data: {
          tenantId: tenant.id, trustAccountId: trust.id, clientId, matterId, type, amountToea: amount,
          direction, status, description, createdBy: users.lina_tovirika.id,
          approvedBy: status === "POSTED" ? users.meri_kila.id : null,
          approvedAt: status === "POSTED" ? new Date() : null,
          postedAt: status === "POSTED" ? new Date() : null,
        },
      });
    }

    const template = await tx.documentTemplate.create({
      data: {
        tenantId: tenant.id, name: "Client engagement letter", category: "LETTER",
        body: "Dear {{client.name}},\n\nWe confirm that Kumul Legal Partners acts for you in {{matter.reference}} — {{matter.title}}.\n\nOur fees are charged at the rates agreed in our engagement terms. GST is applied where applicable.\n\nYours faithfully,\n{{firm.name}}",
        createdBy: users.meri_kila.id,
      },
    });
    const letter = "Dear Tari Landowners Association,\n\nWe confirm that Kumul Legal Partners acts for you in KLP-2026-0001 — Customary land title dispute — Tari.\n\nYours faithfully,\nKumul Legal Partners";
    const storedLetter = await storeText(tenant.id, "engagement-letter.txt", letter);
    const document = await tx.document.create({
      data: {
        tenantId: tenant.id, matterId: matter1.id, templateId: template.id,
        name: "Engagement letter — Tari Landowners Association", category: "LETTER",
        storageKey: storedLetter.key, mimeType: "text/plain; charset=utf-8", sizeBytes: storedLetter.sizeBytes,
        visibility: "CLIENT", contentText: letter, createdBy: users.joseph_kaupa.id,
      },
    });
    await tx.documentVersion.create({
      data: { tenantId: tenant.id, documentId: document.id, version: 1, storageKey: storedLetter.key, sizeBytes: storedLetter.sizeBytes, checksum: storedLetter.checksum, createdBy: users.joseph_kaupa.id },
    });
    const noteText = "File note: witnesses confirmed the boundary markers at the old coffee plantation.\n";
    const storedNote = await storeText(tenant.id, "file-note.txt", noteText);
    await tx.document.create({
      data: {
        tenantId: tenant.id, matterId: matter1.id, name: "File note — witness interviews", category: "FILE_NOTE",
        storageKey: storedNote.key, mimeType: "text/plain; charset=utf-8", sizeBytes: storedNote.sizeBytes,
        visibility: "INTERNAL", contentText: noteText, createdBy: users.jacob_wani.id,
      },
    });

    await tx.retainer.create({
      data: { tenantId: tenant.id, clientId: coffee.id, matterId: matter2.id, amountToea: 1000000, balanceToea: 600000, receivedAt: daysAgo(60), reference: "BSP-RET-001", createdBy: users.lina_tovirika.id },
    });
    await tx.workflowDefinition.create({
      data: { tenantId: tenant.id, name: "Matter closure approval", entityType: "MATTER_CLOSE", steps: [{ name: "Partner sign-off", approverRole: "PARTNER", dueDays: 3 }] },
    });
    await tx.meeting.create({
      data: { tenantId: tenant.id, matterId: matter1.id, title: "Client conference — Tari", startsAt: daysAhead(5), endsAt: daysAhead(5), location: "Port Moresby office", attendees: [users.jacob_wani.id], notes: "Discuss mediation strategy.", createdBy: users.jacob_wani.id },
    });
    await tx.communicationLog.createMany({
      data: [
        { tenantId: tenant.id, clientId: tari.id, matterId: matter1.id, channel: "PHONE", direction: "INBOUND", subject: "Court date", body: "Chairman called to confirm the directions hearing date.", occurredAt: daysAgo(8), createdBy: users.jacob_wani.id },
        { tenantId: tenant.id, clientId: coffee.id, matterId: matter2.id, channel: "EMAIL", direction: "OUTBOUND", subject: "Draft offtake agreement", body: "Sent first draft for review.", occurredAt: daysAgo(10), createdBy: users.meri_kila.id },
      ],
    });
    await tx.sequence.createMany({ data: [{ tenantId: tenant.id, key: "matter", value: 4 }, { tenantId: tenant.id, key: "invoice", value: 2 }] });
    await tx.auditLog.create({
      data: { tenantId: tenant.id, actorId: users.meri_kila.id, action: "TENANT_SEEDED", entity: "Tenant", entityId: tenant.id, detail: { source: "seed", matters: 4, clients: 4 } },
    });
  });

  console.log(`[seed] created ${tenant.name} (${tenant.slug})`);
  console.log(`[seed] login: meri.kila@kumullegal.pg / ${PASSWORD}`);
  console.log(`[seed] finance: lina.tovirika@kumullegal.pg / ${PASSWORD}`);
  console.log(`[seed] client portal: rebecca.kora@pngcoffee.pg / ${PASSWORD}`);
  console.log(`[seed] starter plan ${starter.code}`);
}

main()
  .catch((error) => {
    console.error("[seed] failed", error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());

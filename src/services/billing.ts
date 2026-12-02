import type { Invoice, InvoiceLine, PaymentMethod, PaymentSource, Prisma } from "@prisma/client";
import type { TenantTx } from "../lib/tenant-db";
import type { AuthContext } from "../lib/auth";
import { badRequest, forbidden, notFound } from "../lib/errors";
import { amountForMinutes, gstFor } from "../lib/money";
import { formatNumber, gstRateBps, invoiceFormat, nextSequence } from "../lib/sequence";

export function invoiceOutstanding(invoice: Pick<Invoice, "totalToea" | "amountPaidToea">): number {
  return Math.max(0, invoice.totalToea - invoice.amountPaidToea);
}

export function recalcTotals(lines: Pick<InvoiceLine, "amountToea" | "gstToea">[]) {
  const subtotalToea = lines.reduce((sum, line) => sum + line.amountToea, 0);
  const gstToea = lines.reduce((sum, line) => sum + line.gstToea, 0);
  return { subtotalToea, gstToea, totalToea: subtotalToea + gstToea };
}

export interface BuildInvoiceInput {
  matterId: string;
  timeEntryIds?: string[];
  disbursementIds?: string[];
  includeFixedFee?: boolean;
  notes?: string;
  dueDate?: Date;
}

/** Builds a DRAFT invoice from unbilled approved time, disbursements and fixed fees. */
export async function buildInvoice(tx: TenantTx, ctx: AuthContext, input: BuildInvoiceInput) {
  const matter = await tx.matter.findFirst({ where: { id: input.matterId } });
  if (!matter) throw notFound("Matter not found");
  const client = await tx.client.findFirst({ where: { id: matter.clientId } });
  if (!client) throw notFound("Client not found");

  const rateBps = gstRateBps(ctx.tenant.settings);
  const taxExempt = client.taxExempt;
  const proBono = matter.billingArrangement === "PRO_BONO";

  const timeEntries = await tx.timeEntry.findMany({
    where: {
      matterId: matter.id,
      invoiceId: null,
      ...(input.timeEntryIds ? { id: { in: input.timeEntryIds } } : {}),
      ...(proBono ? { status: { in: ["APPROVED", "SUBMITTED", "DRAFT"] } } : { status: "APPROVED", billable: true }),
    },
  });
  const disbursements = await tx.disbursement.findMany({
    where: {
      matterId: matter.id,
      invoiceId: null,
      ...(input.disbursementIds ? { id: { in: input.disbursementIds } } : {}),
      billable: true,
    },
  });

  const lines: {
    lineType: "TIME" | "DISBURSEMENT" | "FIXED_FEE";
    description: string;
    quantity: number;
    unitPriceToea: number;
    amountToea: number;
    gstToea: number;
    timeEntryId?: string;
    disbursementId?: string;
  }[] = [];

  for (const entry of timeEntries) {
    const amount = proBono ? 0 : amountForMinutes(entry.minutes, entry.rateToea);
    lines.push({
      lineType: "TIME",
      description: `${entry.date.toISOString().slice(0, 10)} — ${entry.narrative}`,
      quantity: 1,
      unitPriceToea: amount,
      amountToea: amount,
      gstToea: gstFor(amount, rateBps, taxExempt),
      timeEntryId: entry.id,
    });
  }
  for (const disb of disbursements) {
    lines.push({
      lineType: "DISBURSEMENT",
      description: `Disbursement — ${disb.description}`,
      quantity: 1,
      unitPriceToea: disb.amountToea,
      amountToea: disb.amountToea,
      gstToea: gstFor(disb.amountToea, rateBps, taxExempt || !disb.gstApplicable),
      disbursementId: disb.id,
    });
  }
  if (
    input.includeFixedFee !== false &&
    matter.billingArrangement === "FIXED" &&
    matter.fixedFeeToea &&
    matter.fixedFeeToea > 0
  ) {
    lines.push({
      lineType: "FIXED_FEE",
      description: `Fixed fee — ${matter.title}`,
      quantity: 1,
      unitPriceToea: matter.fixedFeeToea,
      amountToea: matter.fixedFeeToea,
      gstToea: gstFor(matter.fixedFeeToea, rateBps, taxExempt),
    });
  }
  if (lines.length === 0) throw badRequest("There is no unbilled approved work for this matter");

  const seq = await nextSequence(tx, ctx.tenantId, "invoice");
  const number = formatNumber(invoiceFormat(ctx.tenant.settings), seq);
  const totals = recalcTotals(lines);

  const invoice = await tx.invoice.create({
    data: {
      tenantId: ctx.tenantId,
      matterId: matter.id,
      clientId: client.id,
      number,
      type: "INVOICE",
      status: "DRAFT",
      gstRate: rateBps,
      taxExempt,
      notes: input.notes ?? null,
      dueDate: input.dueDate ?? null,
      createdBy: ctx.userId,
      subtotalToea: totals.subtotalToea,
      gstToea: totals.gstToea,
      totalToea: totals.totalToea,
      lines: {
        create: lines.map((line) => ({
          tenantId: ctx.tenantId,
          lineType: line.lineType,
          description: line.description,
          quantity: line.quantity,
          unitPriceToea: line.unitPriceToea,
          amountToea: line.amountToea,
          gstToea: line.gstToea,
          timeEntryId: line.timeEntryId ?? null,
          disbursementId: line.disbursementId ?? null,
        })),
      },
    },
    include: { lines: true },
  });

  for (const line of lines) {
    if (line.timeEntryId) {
      await tx.timeEntry.update({ where: { id: line.timeEntryId }, data: { invoiceId: invoice.id } });
    }
    if (line.disbursementId) {
      await tx.disbursement.update({ where: { id: line.disbursementId }, data: { invoiceId: invoice.id } });
    }
  }
  return invoice;
}

export async function recalcInvoice(tx: TenantTx, invoiceId: string) {
  const lines = await tx.invoiceLine.findMany({ where: { invoiceId } });
  const totals = recalcTotals(lines);
  return tx.invoice.update({ where: { id: invoiceId }, data: totals });
}

export interface AllocationInput {
  invoiceId: string;
  amountToea: number;
}

export interface PaymentInput {
  clientId: string;
  amountToea: number;
  method: PaymentMethod;
  source: PaymentSource;
  receivedAt?: Date;
  reference?: string;
  notes?: string;
  allocations: AllocationInput[];
  createdBy: string | null;
}

/** Records a payment and allocates it. Never allocates more than is owed. */
export async function recordPayment(tx: TenantTx, tenantId: string, input: PaymentInput) {
  if (input.amountToea <= 0) throw badRequest("Payment amount must be positive");
  const allocated = input.allocations.reduce((sum, a) => sum + a.amountToea, 0);
  if (allocated > input.amountToea) throw badRequest("Allocations exceed the payment amount");

  const payment = await tx.payment.create({
    data: {
      tenantId,
      clientId: input.clientId,
      amountToea: input.amountToea,
      method: input.method,
      source: input.source,
      receivedAt: input.receivedAt ?? new Date(),
      reference: input.reference ?? null,
      notes: input.notes ?? null,
      createdBy: input.createdBy,
    },
  });

  for (const allocation of input.allocations) {
    if (allocation.amountToea <= 0) continue;
    const invoice = await tx.invoice.findFirst({ where: { id: allocation.invoiceId } });
    if (!invoice) throw notFound("Invoice not found");
    if (invoice.clientId !== input.clientId) throw badRequest("Invoice belongs to a different client");
    if (!["ISSUED", "PARTIALLY_PAID"].includes(invoice.status)) {
      throw badRequest("Only issued invoices can receive payments");
    }
    const outstanding = invoiceOutstanding(invoice);
    if (allocation.amountToea > outstanding) throw badRequest("Allocation exceeds the invoice balance");

    await tx.paymentAllocation.create({
      data: {
        tenantId,
        paymentId: payment.id,
        invoiceId: invoice.id,
        amountToea: allocation.amountToea,
      },
    });
    const paid = invoice.amountPaidToea + allocation.amountToea;
    await tx.invoice.update({
      where: { id: invoice.id },
      data: {
        amountPaidToea: paid,
        status: paid >= invoice.totalToea ? "PAID" : "PARTIALLY_PAID",
      },
    });
  }

  await tx.payment.update({ where: { id: payment.id }, data: { allocatedToea: allocated } });
  return payment;
}

export async function applyRetainer(
  tx: TenantTx,
  tenantId: string,
  retainerId: string,
  invoiceId: string,
  amountToea: number,
  userId: string | null
) {
  const retainer = await tx.retainer.findFirst({ where: { id: retainerId } });
  if (!retainer) throw notFound("Retainer not found");
  if (retainer.balanceToea < amountToea) throw badRequest("Retainer balance is insufficient");
  const invoice = await tx.invoice.findFirst({ where: { id: invoiceId } });
  if (!invoice) throw notFound("Invoice not found");
  if (invoice.clientId !== retainer.clientId) throw badRequest("Retainer and invoice belong to different clients");
  if (amountToea > invoiceOutstanding(invoice)) throw badRequest("Amount exceeds the invoice balance");

  const payment = await recordPayment(tx, tenantId, {
    clientId: retainer.clientId,
    amountToea,
    method: "TRUST_TRANSFER",
    source: "RETAINER",
    reference: `Retainer ${retainer.id}`,
    allocations: [{ invoiceId, amountToea }],
    createdBy: userId,
  });
  await tx.retainer.update({
    where: { id: retainer.id },
    data: { balanceToea: { decrement: amountToea } },
  });
  return payment;
}

/** Credit note with negative lines. Reduces the original invoice's outstanding balance. */
export async function createCreditNote(
  tx: TenantTx,
  ctx: AuthContext,
  invoiceId: string,
  reason: string
) {
  const original = await tx.invoice.findFirst({ where: { id: invoiceId }, include: { lines: true } });
  if (!original) throw notFound("Invoice not found");
  if (original.type !== "INVOICE") throw badRequest("Only an invoice can be credited");
  if (!["ISSUED", "PARTIALLY_PAID", "PAID"].includes(original.status)) {
    throw badRequest("Only an issued invoice can be credited");
  }
  const outstanding = invoiceOutstanding(original);
  if (outstanding <= 0) throw badRequest("Invoice has no outstanding balance to credit");

  const seq = await nextSequence(tx, ctx.tenantId, "credit_note");
  const number = formatNumber("CN-{YYYY}-{SEQ:5}", seq);
  const credit = await tx.invoice.create({
    data: {
      tenantId: ctx.tenantId,
      matterId: original.matterId,
      clientId: original.clientId,
      number,
      type: "CREDIT_NOTE",
      status: "ISSUED",
      issueDate: new Date(),
      gstRate: original.gstRate,
      taxExempt: original.taxExempt,
      notes: reason,
      relatedInvoiceId: original.id,
      createdBy: ctx.userId,
      subtotalToea: -original.subtotalToea,
      gstToea: -original.gstToea,
      totalToea: -original.totalToea,
      lines: {
        create: original.lines.map((line) => ({
          tenantId: ctx.tenantId,
          lineType: "CREDIT",
          description: `Credit — ${line.description}`,
          quantity: line.quantity,
          unitPriceToea: -line.unitPriceToea,
          amountToea: -line.amountToea,
          gstToea: -line.gstToea,
        })),
      },
    },
    include: { lines: true },
  });

  const applied = Math.min(Math.abs(credit.totalToea), outstanding);
  const paid = original.amountPaidToea + applied;
  await tx.invoice.update({
    where: { id: original.id },
    data: { amountPaidToea: paid, status: paid >= original.totalToea ? "PAID" : "PARTIALLY_PAID" },
  });
  return { credit, appliedToea: applied };
}

export interface AgeingRow {
  invoiceId: string;
  number: string;
  clientId: string;
  clientName: string;
  dueDate: string | null;
  totalToea: number;
  paidToea: number;
  outstandingToea: number;
  daysOverdue: number;
  bucket: "CURRENT" | "1-30" | "31-60" | "61-90" | "90+";
}

export async function debtorAgeing(tx: TenantTx, asOf = new Date()): Promise<AgeingRow[]> {
  const invoices = await tx.invoice.findMany({
    where: { type: "INVOICE", status: { in: ["ISSUED", "PARTIALLY_PAID"] } },
  });
  const clients = await tx.client.findMany({
    where: { id: { in: [...new Set(invoices.map((i) => i.clientId))] } },
    select: { id: true, name: true },
  });
  const names = new Map(clients.map((c) => [c.id, c.name]));
  return invoices
    .map((invoice) => {
      const outstanding = invoiceOutstanding(invoice);
      const due = invoice.dueDate ?? invoice.issueDate ?? invoice.createdAt;
      const days = Math.floor((asOf.getTime() - due.getTime()) / (24 * 60 * 60 * 1000));
      const bucket: AgeingRow["bucket"] =
        days <= 0 ? "CURRENT" : days <= 30 ? "1-30" : days <= 60 ? "31-60" : days <= 90 ? "61-90" : "90+";
      return {
        invoiceId: invoice.id,
        number: invoice.number,
        clientId: invoice.clientId,
        clientName: names.get(invoice.clientId) ?? "",
        dueDate: invoice.dueDate ? invoice.dueDate.toISOString() : null,
        totalToea: invoice.totalToea,
        paidToea: invoice.amountPaidToea,
        outstandingToea: outstanding,
        daysOverdue: Math.max(0, days),
        bucket,
      };
    })
    .filter((row) => row.outstandingToea > 0)
    .sort((a, b) => b.daysOverdue - a.daysOverdue);
}

export function assertNotSelfApproval(createdBy: string | null, approverId: string | null) {
  if (createdBy && approverId && createdBy === approverId) {
    throw forbidden("The creator of a bill cannot approve it (maker-checker)");
  }
}

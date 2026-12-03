import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { withTenant } from "../lib/tenant-db";
import { requireAuth } from "../lib/auth";
import { assertPermission } from "../lib/permissions";
import { visibleMatterIds } from "../lib/access";
import { amountForMinutes } from "../lib/money";
import { csv, monthBounds } from "./helpers";
import { debtorAgeing, invoiceOutstanding } from "../services/billing";
import { trustSummary } from "../services/trust";
import { tablePdf } from "../lib/pdf";

function period(query: Record<string, unknown>) {
  const from = query.from ? new Date(String(query.from)) : monthBounds().start;
  const to = query.to ? new Date(String(query.to)) : new Date();
  return { from, to };
}

function sendRows(
  request: FastifyRequest,
  reply: FastifyReply,
  rows: Record<string, unknown>[],
  filename: string
) {
  const format = (request.query as Record<string, unknown>).format;
  if (format === "csv") {
    reply.header("content-type", "text/csv; charset=utf-8");
    reply.header("content-disposition", `attachment; filename=${filename}.csv`);
    return reply.send(csv(rows));
  }
  if (format === "pdf") {
    reply.header("content-type", "application/pdf");
    reply.header("content-disposition", `attachment; filename=${filename}.pdf`);
    return reply.send(tablePdf(filename.replace(/-/g, " "), rows));
  }
  return { rows };
}

export async function registerReportRoutes(app: FastifyInstance) {
  app.get("/api/reports/dashboard", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "report:read");
    const now = new Date();
    const in14 = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000);
    return withTenant(ctx.tenantId, async (tx) => {
      const ids = await visibleMatterIds(tx, ctx);
      const matters = await tx.matter.findMany({ where: { ...(ids === null ? {} : { id: { in: ids } }) } });
      const tasks = await tx.matterTask.findMany({
        where: {
          ...(ids === null ? {} : { matterId: { in: ids } }),
          ...(ctx.role === "LAWYER" || ctx.role === "PARALEGAL" ? { assigneeId: ctx.userId ?? undefined } : {}),
          status: { in: ["TODO", "IN_PROGRESS"] },
        },
        orderBy: { dueAt: "asc" },
        take: 20,
      });
      const upcoming = await tx.courtDiaryEntry.findMany({
        where: {
          ...(ids === null ? {} : { OR: [{ matterId: { in: ids } }, { matterId: null }] }),
          scheduledAt: { gte: now, lte: in14 },
          status: "SCHEDULED",
        },
        orderBy: { scheduledAt: "asc" },
        take: 20,
      });
      const invoices = await tx.invoice.findMany({
        where: { type: "INVOICE", status: { in: ["ISSUED", "PARTIALLY_PAID"] } },
      });
      const outstanding = invoices.reduce((sum, i) => sum + invoiceOutstanding(i), 0);
      const overdue = invoices
        .filter((i) => i.dueDate && i.dueDate < now)
        .reduce((sum, i) => sum + invoiceOutstanding(i), 0);
      const month = monthBounds(now);
      const monthInvoices = await tx.invoice.findMany({
        where: { type: "INVOICE", issueDate: { gte: month.start, lt: month.end } },
      });
      const monthPayments = await tx.payment.findMany({
        where: { receivedAt: { gte: month.start, lt: month.end } },
      });
      const trust = await trustSummary(tx);
      return {
        role: ctx.role,
        counts: {
          clients: await tx.client.count({ where: { active: true } }),
          openMatters: matters.filter((m) => m.status === "OPEN").length,
          draftMatters: matters.filter((m) => m.status === "DRAFT").length,
          myTasks: tasks.length,
          pendingApprovals: await tx.workflowStep.count({ where: { status: "PENDING" } }),
        },
        tasks,
        upcoming,
        billing: {
          outstandingToea: outstanding,
          overdueToea: overdue,
          invoicedThisMonthToea: monthInvoices.reduce((sum, i) => sum + i.totalToea, 0),
          receivedThisMonthToea: monthPayments.reduce((sum, p) => sum + p.amountToea, 0),
        },
        trust: { totalToea: trust.totalToea, clientsWithFunds: trust.balances.length },
      };
    });
  });

  app.get("/api/reports/workload", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "report:read");
    const { from, to } = period(request.query as Record<string, unknown>);
    const rows = await withTenant(ctx.tenantId, async (tx) => {
      const ids = await visibleMatterIds(tx, ctx);
      const [lawyers, matters, tasks, time] = await Promise.all([
        tx.membership.findMany({ where: { role: { in: ["LAWYER", "PARALEGAL"] }, active: true } }),
        tx.matter.findMany({ where: { ...(ids === null ? {} : { id: { in: ids } }), status: "OPEN" } }),
        tx.matterTask.findMany({ where: { status: { in: ["TODO", "IN_PROGRESS"] } } }),
        tx.timeEntry.findMany({ where: { date: { gte: from, lte: to } } }),
      ]);
      const users = await tx.$queryRaw<{ id: string; name: string }[]>`SELECT id, name FROM "User"`;
      const names = new Map(users.map((u) => [u.id, u.name]));
      return lawyers.map((lawyer) => {
        const minutes = time.filter((t) => t.lawyerId === lawyer.userId).reduce((sum, t) => sum + t.minutes, 0);
        const billable = time
          .filter((t) => t.lawyerId === lawyer.userId && t.billable)
          .reduce((sum, t) => sum + amountForMinutes(t.minutes, t.rateToea), 0);
        return {
          userId: lawyer.userId,
          name: names.get(lawyer.userId) ?? "",
          openMatters: matters.filter((m) => m.responsibleLawyerId === lawyer.userId).length,
          openTasks: tasks.filter((t) => t.assigneeId === lawyer.userId).length,
          minutes,
          billableValueToea: billable,
        };
      });
    });
    return sendRows(request, reply, rows as unknown as Record<string, unknown>[], "workload");
  });

  app.get("/api/reports/lawyer-performance", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "report:read");
    const { from, to } = period(request.query as Record<string, unknown>);
    const rows = await withTenant(ctx.tenantId, async (tx) => {
      const [lawyers, time] = await Promise.all([
        tx.membership.findMany({ where: { role: { in: ["LAWYER", "PARALEGAL"] }, active: true } }),
        tx.timeEntry.findMany({ where: { date: { gte: from, lte: to } } }),
      ]);
      const users = await tx.$queryRaw<{ id: string; name: string }[]>`SELECT id, name FROM "User"`;
      const names = new Map(users.map((u) => [u.id, u.name]));
      return lawyers.map((lawyer) => {
        const own = time.filter((t) => t.lawyerId === lawyer.userId);
        const minutes = own.reduce((sum, t) => sum + t.minutes, 0);
        const billableMinutes = own.filter((t) => t.billable).reduce((sum, t) => sum + t.minutes, 0);
        const value = own
          .filter((t) => t.billable)
          .reduce((sum, t) => sum + amountForMinutes(t.minutes, t.rateToea), 0);
        const billed = own
          .filter((t) => t.status === "BILLED")
          .reduce((sum, t) => sum + amountForMinutes(t.minutes, t.rateToea), 0);
        return {
          userId: lawyer.userId,
          name: names.get(lawyer.userId) ?? "",
          minutes,
          billableMinutes,
          nonBillableMinutes: minutes - billableMinutes,
          utilisationPct: minutes === 0 ? 0 : Math.round((billableMinutes / minutes) * 1000) / 10,
          billableValueToea: value,
          billedValueToea: billed,
        };
      });
    });
    return sendRows(request, reply, rows as unknown as Record<string, unknown>[], "lawyer-performance");
  });

  app.get("/api/reports/revenue", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "report:read");
    const { from, to } = period(request.query as Record<string, unknown>);
    const rows = await withTenant(ctx.tenantId, async (tx) => {
      const [invoices, payments] = await Promise.all([
        tx.invoice.findMany({
          where: { type: "INVOICE", status: { in: ["ISSUED", "PARTIALLY_PAID", "PAID"] }, issueDate: { gte: from, lte: to } },
        }),
        tx.payment.findMany({ where: { receivedAt: { gte: from, lte: to } } }),
      ]);
      const map = new Map<string, { month: string; invoicedToea: number; gstToea: number; paidToea: number; receivedToea: number }>();
      const key = (d: Date) => d.toISOString().slice(0, 7);
      for (const invoice of invoices) {
        const month = key(invoice.issueDate ?? invoice.createdAt);
        const row = map.get(month) ?? { month, invoicedToea: 0, gstToea: 0, paidToea: 0, receivedToea: 0 };
        row.invoicedToea += invoice.totalToea;
        row.gstToea += invoice.gstToea;
        row.paidToea += invoice.amountPaidToea;
        map.set(month, row);
      }
      for (const payment of payments) {
        const month = key(payment.receivedAt);
        const row = map.get(month) ?? { month, invoicedToea: 0, gstToea: 0, paidToea: 0, receivedToea: 0 };
        row.receivedToea += payment.amountToea;
        map.set(month, row);
      }
      return [...map.values()].sort((a, b) => a.month.localeCompare(b.month));
    });
    return sendRows(request, reply, rows as unknown as Record<string, unknown>[], "revenue");
  });

  app.get("/api/reports/outstanding", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "report:read");
    const rows = await withTenant(ctx.tenantId, (tx) => debtorAgeing(tx));
    if ((request.query as Record<string, unknown>).format === "csv") {
      return sendRows(request, reply, rows as unknown as Record<string, unknown>[], "outstanding");
    }
    const byClient = new Map<string, { clientId: string; clientName: string; outstandingToea: number; invoices: number }>();
    for (const row of rows) {
      const entry = byClient.get(row.clientId) ?? {
        clientId: row.clientId,
        clientName: row.clientName,
        outstandingToea: 0,
        invoices: 0,
      };
      entry.outstandingToea += row.outstandingToea;
      entry.invoices += 1;
      byClient.set(row.clientId, entry);
    }
    return {
      rows,
      byClient: [...byClient.values()].sort((a, b) => b.outstandingToea - a.outstandingToea),
      totalOutstandingToea: rows.reduce((sum, r) => sum + r.outstandingToea, 0),
    };
  });

  app.get("/api/reports/trust", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "report:read");
    const summary = await withTenant(ctx.tenantId, (tx) => trustSummary(tx));
    if ((request.query as Record<string, unknown>).format === "csv") {
      return sendRows(request, reply, summary.balances as unknown as Record<string, unknown>[], "trust-balances");
    }
    return summary;
  });

  app.get("/api/reports/expenses", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "report:read");
    const { from, to } = period(request.query as Record<string, unknown>);
    const rows = await withTenant(ctx.tenantId, async (tx) => {
      const disbursements = await tx.disbursement.findMany({
        where: { date: { gte: from, lte: to } },
        orderBy: { date: "asc" },
      });
      const matters = await tx.matter.findMany({
        where: { id: { in: [...new Set(disbursements.map((d) => d.matterId))] } },
        select: { id: true, reference: true, title: true },
      });
      const map = new Map(matters.map((m) => [m.id, m]));
      return disbursements.map((d) => ({
        id: d.id,
        date: d.date.toISOString().slice(0, 10),
        matter: map.get(d.matterId)?.reference ?? d.matterId,
        description: d.description,
        amountToea: d.amountToea,
        billable: d.billable,
      }));
    });
    return sendRows(request, reply, rows as unknown as Record<string, unknown>[], "expenses");
  });

  app.get("/api/reports/client-profitability", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "report:read");
    const { from, to } = period(request.query as Record<string, unknown>);
    const rows = await withTenant(ctx.tenantId, async (tx) => {
      const [clients, invoices, disbursements, time] = await Promise.all([
        tx.client.findMany({ where: { active: true } }),
        tx.invoice.findMany({ where: { type: "INVOICE", issueDate: { gte: from, lte: to } } }),
        tx.disbursement.findMany({ where: { date: { gte: from, lte: to } } }),
        tx.timeEntry.findMany({ where: { date: { gte: from, lte: to } } }),
      ]);
      const matters = await tx.matter.findMany({ select: { id: true, clientId: true } });
      const matterClient = new Map(matters.map((m) => [m.id, m.clientId]));
      return clients.map((client) => {
        const clientInvoices = invoices.filter((i) => i.clientId === client.id);
        const clientTime = time.filter((t) => matterClient.get(t.matterId) === client.id);
        return {
          clientId: client.id,
          clientName: client.name,
          invoicedToea: clientInvoices.reduce((sum, i) => sum + i.totalToea, 0),
          paidToea: clientInvoices.reduce((sum, i) => sum + i.amountPaidToea, 0),
          outstandingToea: clientInvoices.reduce((sum, i) => sum + invoiceOutstanding(i), 0),
          disbursementsToea: disbursements
            .filter((d) => matterClient.get(d.matterId) === client.id)
            .reduce((sum, d) => sum + d.amountToea, 0),
          timeValueToea: clientTime
            .filter((t) => t.billable)
            .reduce((sum, t) => sum + amountForMinutes(t.minutes, t.rateToea), 0),
        };
      });
    });
    return sendRows(request, reply, rows as unknown as Record<string, unknown>[], "client-profitability");
  });

  app.get("/api/reports/wip", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "report:read");
    const rows = await withTenant(ctx.tenantId, async (tx) => {
      const ids = await visibleMatterIds(tx, ctx);
      const matters = await tx.matter.findMany({
        where: { ...(ids === null ? {} : { id: { in: ids } }), status: { in: ["OPEN", "ON_HOLD"] } },
        include: { client: { select: { name: true } } },
      });
      const [time, disbursements] = await Promise.all([
        tx.timeEntry.findMany({ where: { invoiceId: null, status: "APPROVED", billable: true } }),
        tx.disbursement.findMany({ where: { invoiceId: null, billable: true } }),
      ]);
      return matters
        .map((matter) => {
          const minutes = time.filter((t) => t.matterId === matter.id).reduce((sum, t) => sum + t.minutes, 0);
          const timeValue = time
            .filter((t) => t.matterId === matter.id)
            .reduce((sum, t) => sum + amountForMinutes(t.minutes, t.rateToea), 0);
          const expenses = disbursements
            .filter((d) => d.matterId === matter.id)
            .reduce((sum, d) => sum + d.amountToea, 0);
          return {
            matterId: matter.id,
            reference: matter.reference,
            matter: matter.title,
            client: matter.client.name,
            minutes,
            timeValueToea: timeValue,
            disbursementsToea: expenses,
            wipToea: timeValue + expenses,
          };
        })
        .filter((row) => row.wipToea > 0)
        .sort((a, b) => b.wipToea - a.wipToea);
    });
    return sendRows(request, reply, rows, "wip");
  });
}

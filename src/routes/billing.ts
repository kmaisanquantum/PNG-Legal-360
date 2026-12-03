import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { withTenant } from "../lib/tenant-db";
import { requireAuth } from "../lib/auth";
import { assertPermission } from "../lib/permissions";
import { getMatterOrThrow, visibleMatterIds } from "../lib/access";
import { badRequest, conflict, forbidden, notFound } from "../lib/errors";
import { parse, zMoney, zPositiveMoney, zUuid } from "../lib/validation";
import { amountForMinutes, gstFor, MAX_TOEA } from "../lib/money";
import { settingsOf } from "../lib/sequence";
import { audit, csv, paging, skipTake } from "./helpers";
import { lookupRate } from "./lawyers";
import {
  applyRetainer,
  assertNotSelfApproval,
  buildInvoice,
  createCreditNote,
  debtorAgeing,
  invoiceOutstanding,
  recalcInvoice,
  recordPayment,
} from "../services/billing";
import { clientTrustBalance, createTrustEntry } from "../services/trust";

const TIME_STATUSES = ["DRAFT", "SUBMITTED", "APPROVED", "BILLED", "WRITTEN_OFF"] as const;
const METHODS = ["CASH", "BANK_TRANSFER", "CHEQUE", "CARD", "TRUST_TRANSFER", "OTHER"] as const;

const timeEntrySchema = z.object({
  matterId: zUuid,
  lawyerId: zUuid.optional(),
  date: z.coerce.date(),
  minutes: z.number().int().min(1).max(24 * 60),
  activityType: z.string().max(60).optional(),
  narrative: z.string().min(1).max(2000),
  rateToea: z.number().int().min(0).max(MAX_TOEA).optional(),
  billable: z.boolean().optional(),
  clientRef: z.string().min(1).max(120).optional(),
});

async function createTimeEntry(
  request: FastifyRequest,
  input: z.infer<typeof timeEntrySchema>,
  ctx: ReturnType<typeof requireAuth>
) {
  return withTenant(ctx.tenantId, async (tx) => {
    const matter = await getMatterOrThrow(tx, ctx, input.matterId, "EDIT");
    if (input.clientRef) {
      const existing = await tx.timeEntry.findFirst({ where: { clientRef: input.clientRef } });
      if (existing) return { entry: existing, duplicate: true };
    }
    const lawyerId = input.lawyerId ?? ctx.userId;
    if (!lawyerId) throw badRequest("A lawyer is required");
    const membership = await tx.membership.findFirst({ where: { userId: lawyerId, active: true } });
    if (!membership) throw badRequest("Lawyer is not a member of this firm");

    const proBono = matter.billingArrangement === "PRO_BONO";
    let rateToea = input.rateToea;
    if (rateToea === undefined) {
      if (proBono) rateToea = 0;
      else {
        const found = await lookupRate(tx, lawyerId, input.date, input.activityType ?? "GENERAL");
        if (found === null) throw badRequest("No rate card covers this date. Add a rate card or supply rateToea.");
        rateToea = found;
      }
    }
    const billable = proBono ? false : input.billable ?? true;
    const entry = await tx.timeEntry.create({
      data: {
        tenantId: ctx.tenantId,
        matterId: matter.id,
        lawyerId,
        date: input.date,
        minutes: input.minutes,
        activityType: input.activityType ?? "GENERAL",
        narrative: input.narrative,
        rateToea,
        billable,
        status: "DRAFT",
        clientRef: input.clientRef ?? null,
        createdBy: ctx.userId,
      },
    });
    await audit(tx, request, "TIME_ENTRY_CREATED", "TimeEntry", entry.id, {
      matterId: matter.id,
      minutes: entry.minutes,
      rateToea: entry.rateToea,
      billable: entry.billable,
    });
    return { entry, duplicate: false };
  });
}

export async function registerBillingRoutes(app: FastifyInstance) {
  app.get("/api/time-entries", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "time:read");
    const q = paging(request.query);
    const query = request.query as Record<string, unknown>;
    const ids = await withTenant(ctx.tenantId, (tx) => visibleMatterIds(tx, ctx));
    const entries = await withTenant(ctx.tenantId, (tx) =>
      tx.timeEntry.findMany({
        where: {
          ...(ids === null ? {} : { matterId: { in: ids } }),
          ...(query.matterId ? { matterId: String(query.matterId) } : {}),
          ...(query.status ? { status: String(query.status) as never } : {}),
          ...(query.from || query.to
            ? { date: { ...(query.from ? { gte: new Date(String(query.from)) } : {}), ...(query.to ? { lte: new Date(String(query.to)) } : {}) } }
            : {}),
        },
        orderBy: { date: "desc" },
        ...skipTake(q),
      })
    );
    return { timeEntries: entries };
  });

  app.post("/api/time-entries", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "time:write");
    const body = parse(timeEntrySchema, request.body);
    const result = await createTimeEntry(request, body, ctx);
    return reply.code(result.duplicate ? 200 : 201).send({
      timeEntry: result.entry,
      duplicate: result.duplicate,
    });
  });

  app.post("/api/time-entries/sync", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "time:write");
    const body = parse(z.object({ entries: z.array(timeEntrySchema).min(1).max(200) }), request.body);
    const results: { clientRef?: string; id?: string; status: string; error?: string }[] = [];
    for (const entry of body.entries) {
      try {
        const result = await createTimeEntry(request, entry, ctx);
        results.push({ clientRef: entry.clientRef, id: result.entry.id, status: result.duplicate ? "DUPLICATE" : "CREATED" });
      } catch (error) {
        results.push({
          clientRef: entry.clientRef,
          status: "FAILED",
          error: error instanceof Error ? error.message : "Failed",
        });
      }
    }
    return reply.code(207).send({ results });
  });

  app.get("/api/attendance", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "time:read");
    const query = request.query as Record<string, unknown>;
    const privileged = ["ADMIN", "PARTNER", "FINANCE"].includes(ctx.role);
    const userId = privileged && query.userId ? String(query.userId) : ctx.userId;
    const records = await withTenant(ctx.tenantId, (tx) =>
      tx.attendance.findMany({
        where: {
          ...(userId ? { userId } : {}),
          ...(query.from || query.to
            ? {
                date: {
                  ...(query.from ? { gte: new Date(String(query.from)) } : {}),
                  ...(query.to ? { lte: new Date(String(query.to)) } : {}),
                },
              }
            : {}),
        },
        orderBy: { date: "desc" },
        take: 366,
      })
    );
    return { attendance: records };
  });

  app.post("/api/attendance", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "time:write");
    const body = parse(
      z.object({
        date: z.coerce.date(),
        status: z.enum(["PRESENT", "REMOTE", "COURT", "LEAVE", "ABSENT"]).optional(),
        checkIn: z.coerce.date().optional(),
        checkOut: z.coerce.date().optional(),
        notes: z.string().max(2000).optional(),
        userId: zUuid.optional(),
      }),
      request.body
    );
    const privileged = ["ADMIN", "PARTNER", "FINANCE"].includes(ctx.role);
    const userId = body.userId && privileged ? body.userId : ctx.userId;
    if (!userId) throw badRequest("A user is required");
    if (!privileged && body.userId && body.userId !== ctx.userId) {
      throw forbidden("You can only record your own attendance");
    }
    const date = new Date(body.date);
    date.setUTCHours(0, 0, 0, 0);
    const record = await withTenant(ctx.tenantId, async (tx) => {
      const membership = await tx.membership.findFirst({ where: { userId, active: true } });
      if (!membership) throw badRequest("User is not a member of this firm");
      const saved = await tx.attendance.upsert({
        where: { tenantId_userId_date: { tenantId: ctx.tenantId, userId, date } },
        create: {
          tenantId: ctx.tenantId,
          userId,
          date,
          status: body.status ?? "PRESENT",
          checkIn: body.checkIn ?? null,
          checkOut: body.checkOut ?? null,
          notes: body.notes ?? null,
          createdBy: ctx.userId,
        },
        update: {
          status: body.status,
          checkIn: body.checkIn,
          checkOut: body.checkOut,
          notes: body.notes,
        },
      });
      await audit(tx, request, "ATTENDANCE_RECORDED", "Attendance", saved.id, {
        userId,
        date: date.toISOString().slice(0, 10),
        status: saved.status,
      });
      return saved;
    });
    return reply.code(201).send({ attendance: record });
  });

  app.patch<{ Params: { id: string } }>("/api/attendance/:id", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "time:write");
    const body = parse(
      z.object({
        status: z.enum(["PRESENT", "REMOTE", "COURT", "LEAVE", "ABSENT"]).optional(),
        checkIn: z.coerce.date().nullable().optional(),
        checkOut: z.coerce.date().nullable().optional(),
        notes: z.string().max(2000).nullable().optional(),
      }),
      request.body
    );
    const record = await withTenant(ctx.tenantId, async (tx) => {
      const existing = await tx.attendance.findFirst({ where: { id: request.params.id } });
      if (!existing) throw notFound("Attendance record not found");
      if (existing.userId !== ctx.userId && !["ADMIN", "PARTNER", "FINANCE"].includes(ctx.role)) {
        throw forbidden("You can only edit your own attendance");
      }
      const updated = await tx.attendance.update({ where: { id: existing.id }, data: body });
      await audit(tx, request, "ATTENDANCE_UPDATED", "Attendance", updated.id, body);
      return updated;
    });
    return { attendance: record };
  });

  app.get("/api/timers", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "time:read");
    const query = request.query as Record<string, unknown>;
    const privileged = ["ADMIN", "PARTNER"].includes(ctx.role);
    const timers = await withTenant(ctx.tenantId, (tx) =>
      tx.timeTimer.findMany({
        where: {
          ...(privileged && query.userId ? { userId: String(query.userId) } : { userId: ctx.userId! }),
          ...(query.status ? { status: String(query.status) } : {}),
        },
        orderBy: { startedAt: "desc" },
        take: 100,
      })
    );
    return { timers };
  });

  app.post("/api/timers", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "time:write");
    const body = parse(
      z.object({
        matterId: zUuid,
        activityType: z.string().max(60).optional(),
        narrative: z.string().max(2000).optional(),
      }),
      request.body
    );
    const timer = await withTenant(ctx.tenantId, async (tx) => {
      await getMatterOrThrow(tx, ctx, body.matterId, "EDIT");
      const running = await tx.timeTimer.findFirst({
        where: { userId: ctx.userId!, status: "RUNNING" },
      });
      if (running) throw badRequest("Stop the running timer before starting another");
      const created = await tx.timeTimer.create({
        data: {
          tenantId: ctx.tenantId,
          userId: ctx.userId!,
          matterId: body.matterId,
          activityType: body.activityType ?? "GENERAL",
          narrative: body.narrative ?? null,
          createdBy: ctx.userId,
        },
      });
      await audit(tx, request, "TIMER_STARTED", "TimeTimer", created.id, {
        matterId: body.matterId,
        activityType: created.activityType,
      });
      return created;
    });
    return reply.code(201).send({ timer });
  });

  app.post<{ Params: { id: string } }>("/api/timers/:id/stop", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "time:write");
    const timer = await withTenant(ctx.tenantId, async (tx) => {
      const existing = await tx.timeTimer.findFirst({ where: { id: request.params.id } });
      if (!existing) throw notFound("Timer not found");
      if (existing.userId !== ctx.userId) throw forbidden("You can only stop your own timer");
      if (existing.status !== "RUNNING") throw badRequest("Timer is not running");
      const stoppedAt = new Date();
      const minutes = Math.max(1, Math.round((stoppedAt.getTime() - existing.startedAt.getTime()) / 60000));
      const updated = await tx.timeTimer.update({
        where: { id: existing.id },
        data: { stoppedAt, minutes, status: "STOPPED" },
      });
      await audit(tx, request, "TIMER_STOPPED", "TimeTimer", updated.id, { minutes });
      return updated;
    });
    return { timer };
  });

  app.post<{ Params: { id: string } }>("/api/timers/:id/commit", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "time:write");
    const body = parse(
      z.object({ narrative: z.string().min(1).max(2000).optional(), billable: z.boolean().optional() }),
      request.body
    );
    const existing = await withTenant(ctx.tenantId, (tx) =>
      tx.timeTimer.findFirst({ where: { id: request.params.id } })
    );
    if (!existing) throw notFound("Timer not found");
    if (existing.userId !== ctx.userId) throw forbidden("You can only commit your own timer");
    if (existing.status !== "STOPPED" || !existing.minutes) throw badRequest("Stop the timer first");
    const result = await createTimeEntry(
      request,
      {
        matterId: existing.matterId,
        lawyerId: existing.userId,
        date: existing.startedAt,
        minutes: existing.minutes,
        activityType: existing.activityType,
        narrative: body.narrative ?? existing.narrative ?? "Timed work",
        billable: body.billable,
      },
      ctx
    );
    await withTenant(ctx.tenantId, async (tx) => {
      await tx.timeTimer.update({ where: { id: existing.id }, data: { status: "COMMITTED" } });
      await audit(tx, request, "TIMER_COMMITTED", "TimeTimer", existing.id, {
        timeEntryId: result.entry.id,
        minutes: existing.minutes,
      });
    });
    return reply.code(201).send({ timer: { ...existing, status: "COMMITTED" }, timeEntry: result.entry });
  });

  app.delete<{ Params: { id: string } }>("/api/timers/:id", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "time:write");
    await withTenant(ctx.tenantId, async (tx) => {
      const existing = await tx.timeTimer.findFirst({ where: { id: request.params.id } });
      if (!existing) throw notFound("Timer not found");
      if (existing.userId !== ctx.userId) throw forbidden("You can only discard your own timer");
      await tx.timeTimer.delete({ where: { id: existing.id } });
      await audit(tx, request, "TIMER_DISCARDED", "TimeTimer", existing.id, { minutes: existing.minutes });
    });
    return { ok: true };
  });

  app.patch<{ Params: { id: string } }>("/api/time-entries/:id", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "time:write");
    const body = parse(
      z.object({
        minutes: z.number().int().min(1).max(24 * 60).optional(),
        narrative: z.string().min(1).max(2000).optional(),
        activityType: z.string().max(60).optional(),
        rateToea: z.number().int().min(0).max(MAX_TOEA).optional(),
        billable: z.boolean().optional(),
        date: z.coerce.date().optional(),
      }),
      request.body
    );
    const entry = await withTenant(ctx.tenantId, async (tx) => {
      const existing = await tx.timeEntry.findFirst({ where: { id: request.params.id } });
      if (!existing) throw notFound("Time entry not found");
      await getMatterOrThrow(tx, ctx, existing.matterId, "EDIT");
      if (!["DRAFT", "SUBMITTED"].includes(existing.status)) throw badRequest("Only draft time can be edited");
      const updated = await tx.timeEntry.update({ where: { id: existing.id }, data: body });
      await audit(tx, request, "TIME_ENTRY_UPDATED", "TimeEntry", updated.id, body);
      return updated;
    });
    return { timeEntry: entry };
  });

  app.post<{ Params: { id: string } }>("/api/time-entries/:id/submit", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "time:write");
    const entry = await withTenant(ctx.tenantId, async (tx) => {
      const existing = await tx.timeEntry.findFirst({ where: { id: request.params.id } });
      if (!existing) throw notFound("Time entry not found");
      await getMatterOrThrow(tx, ctx, existing.matterId, "EDIT");
      if (existing.status !== "DRAFT") throw badRequest("Only draft time can be submitted");
      const updated = await tx.timeEntry.update({ where: { id: existing.id }, data: { status: "SUBMITTED" } });
      await audit(tx, request, "TIME_ENTRY_SUBMITTED", "TimeEntry", updated.id, {});
      return updated;
    });
    return { timeEntry: entry };
  });

  app.post<{ Params: { id: string } }>("/api/time-entries/:id/approve", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "billing:approve");
    const entry = await withTenant(ctx.tenantId, async (tx) => {
      const existing = await tx.timeEntry.findFirst({ where: { id: request.params.id } });
      if (!existing) throw notFound("Time entry not found");
      await getMatterOrThrow(tx, ctx, existing.matterId, "VIEW");
      if (!["DRAFT", "SUBMITTED"].includes(existing.status)) throw badRequest("Time entry cannot be approved");
      const updated = await tx.timeEntry.update({ where: { id: existing.id }, data: { status: "APPROVED" } });
      await audit(tx, request, "TIME_ENTRY_APPROVED", "TimeEntry", updated.id, {});
      return updated;
    });
    return { timeEntry: entry };
  });

  app.post<{ Params: { id: string } }>("/api/time-entries/:id/write-off", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "billing:write");
    const body = parse(z.object({ reason: z.string().max(1000).optional() }), request.body);
    const entry = await withTenant(ctx.tenantId, async (tx) => {
      const existing = await tx.timeEntry.findFirst({ where: { id: request.params.id } });
      if (!existing) throw notFound("Time entry not found");
      await getMatterOrThrow(tx, ctx, existing.matterId, "VIEW");
      if (existing.invoiceId) throw badRequest("Time entry is already on an invoice");
      const updated = await tx.timeEntry.update({ where: { id: existing.id }, data: { status: "WRITTEN_OFF", billable: false } });
      await audit(tx, request, "TIME_ENTRY_WRITTEN_OFF", "TimeEntry", updated.id, { reason: body.reason ?? null });
      return updated;
    });
    return { timeEntry: entry };
  });

  app.get("/api/disbursements", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "billing:read");
    const query = request.query as Record<string, unknown>;
    const ids = await withTenant(ctx.tenantId, (tx) => visibleMatterIds(tx, ctx));
    const rows = await withTenant(ctx.tenantId, (tx) =>
      tx.disbursement.findMany({
        where: {
          ...(ids === null ? {} : { matterId: { in: ids } }),
          ...(query.matterId ? { matterId: String(query.matterId) } : {}),
        },
        orderBy: { date: "desc" },
        take: 500,
      })
    );
    return { disbursements: rows };
  });

  app.post("/api/disbursements", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "billing:write");
    const body = parse(
      z.object({
        matterId: zUuid,
        date: z.coerce.date(),
        description: z.string().min(1).max(300),
        amountToea: zPositiveMoney,
        gstApplicable: z.boolean().optional(),
        billable: z.boolean().optional(),
        receiptRef: z.string().max(120).optional(),
      }),
      request.body
    );
    const row = await withTenant(ctx.tenantId, async (tx) => {
      const matter = await getMatterOrThrow(tx, ctx, body.matterId, "EDIT");
      const created = await tx.disbursement.create({
        data: {
          tenantId: ctx.tenantId,
          matterId: matter.id,
          date: body.date,
          description: body.description,
          amountToea: body.amountToea,
          gstApplicable: body.gstApplicable ?? true,
          billable: body.billable ?? true,
          receiptRef: body.receiptRef ?? null,
          createdBy: ctx.userId,
        },
      });
      await audit(tx, request, "DISBURSEMENT_CREATED", "Disbursement", created.id, {
        matterId: matter.id,
        amountToea: created.amountToea,
      });
      return created;
    });
    return reply.code(201).send({ disbursement: row });
  });

  app.get("/api/invoices", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "billing:read");
    const q = paging(request.query);
    const query = request.query as Record<string, unknown>;
    const ids = await withTenant(ctx.tenantId, (tx) => visibleMatterIds(tx, ctx));
    const invoices = await withTenant(ctx.tenantId, (tx) =>
      tx.invoice.findMany({
        where: {
          ...(ids === null ? {} : { OR: [{ matterId: { in: ids } }, { matterId: null }] }),
          ...(query.status ? { status: String(query.status) as never } : {}),
          ...(query.clientId ? { clientId: String(query.clientId) } : {}),
          ...(query.matterId ? { matterId: String(query.matterId) } : {}),
          ...(query.type ? { type: String(query.type) as never } : {}),
        },
        include: { matter: { select: { id: true, reference: true, title: true } } },
        orderBy: { createdAt: "desc" },
        ...skipTake(q),
      })
    );
    const clients = await withTenant(ctx.tenantId, (tx) =>
      tx.client.findMany({
        where: { id: { in: [...new Set(invoices.map((i) => i.clientId))] } },
        select: { id: true, name: true },
      })
    );
    const clientMap = new Map(clients.map((c) => [c.id, c]));
    return {
      invoices: invoices.map((i) => ({
        ...i,
        client: clientMap.get(i.clientId) ?? null,
        outstandingToea: invoiceOutstanding(i),
      })),
    };
  });

  app.post("/api/invoices", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "billing:write");
    const body = parse(
      z.object({
        matterId: zUuid,
        timeEntryIds: z.array(zUuid).max(500).optional(),
        disbursementIds: z.array(zUuid).max(500).optional(),
        includeFixedFee: z.boolean().optional(),
        notes: z.string().max(2000).optional(),
        dueDate: z.coerce.date().optional(),
      }),
      request.body
    );
    const invoice = await withTenant(ctx.tenantId, async (tx) => {
      await getMatterOrThrow(tx, ctx, body.matterId, "EDIT");
      const created = await buildInvoice(tx, ctx, body);
      await audit(tx, request, "INVOICE_DRAFTED", "Invoice", created.id, {
        number: created.number,
        totalToea: created.totalToea,
        gstToea: created.gstToea,
      });
      return created;
    });
    return reply.code(201).send({ invoice });
  });

  app.get<{ Params: { id: string } }>("/api/invoices/:id", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "billing:read");
    const invoice = await withTenant(ctx.tenantId, async (tx) => {
      const row = await tx.invoice.findFirst({
        where: { id: request.params.id },
        include: { lines: true, allocations: true, matter: true },
      });
      if (!row) throw notFound("Invoice not found");
      if (row.matterId) await getMatterOrThrow(tx, ctx, row.matterId, "VIEW");
      const client = await tx.client.findFirst({ where: { id: row.clientId } });
      return { ...row, client };
    });
    return { invoice: { ...invoice, outstandingToea: invoiceOutstanding(invoice) } };
  });

  app.patch<{ Params: { id: string } }>("/api/invoices/:id", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "billing:write");
    const body = parse(
      z.object({ notes: z.string().max(2000).nullable().optional(), dueDate: z.coerce.date().nullable().optional() }),
      request.body
    );
    const invoice = await withTenant(ctx.tenantId, async (tx) => {
      const row = await tx.invoice.findFirst({ where: { id: request.params.id } });
      if (!row) throw notFound("Invoice not found");
      if (row.matterId) await getMatterOrThrow(tx, ctx, row.matterId, "EDIT");
      if (row.status !== "DRAFT") throw badRequest("Only a draft invoice can be edited");
      const updated = await tx.invoice.update({ where: { id: row.id }, data: body });
      await audit(tx, request, "INVOICE_UPDATED", "Invoice", updated.id, body);
      return updated;
    });
    return { invoice };
  });

  app.post<{ Params: { id: string } }>("/api/invoices/:id/lines", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "billing:write");
    const body = parse(
      z.object({
        description: z.string().min(1).max(300),
        amountToea: z.number().int().min(-MAX_TOEA).max(MAX_TOEA),
        gstApplicable: z.boolean().optional(),
      }),
      request.body
    );
    const invoice = await withTenant(ctx.tenantId, async (tx) => {
      const row = await tx.invoice.findFirst({ where: { id: request.params.id } });
      if (!row) throw notFound("Invoice not found");
      if (row.matterId) await getMatterOrThrow(tx, ctx, row.matterId, "EDIT");
      if (row.status !== "DRAFT") throw badRequest("Only a draft invoice can be adjusted");
      const sign = body.amountToea < 0 ? -1 : 1;
      const gst = gstFor(Math.abs(body.amountToea), row.gstRate, row.taxExempt || body.gstApplicable === false) * sign;
      await tx.invoiceLine.create({
        data: {
          tenantId: ctx.tenantId,
          invoiceId: row.id,
          lineType: "ADJUSTMENT",
          description: body.description,
          quantity: 1,
          unitPriceToea: body.amountToea,
          amountToea: body.amountToea,
          gstToea: gst,
        },
      });
      const updated = await recalcInvoice(tx, row.id);
      await audit(tx, request, "INVOICE_ADJUSTED", "Invoice", row.id, { amountToea: body.amountToea });
      return updated;
    });
    return reply.code(201).send({ invoice });
  });

  app.delete<{ Params: { id: string; lineId: string } }>("/api/invoices/:id/lines/:lineId", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "billing:write");
    await withTenant(ctx.tenantId, async (tx) => {
      const row = await tx.invoice.findFirst({ where: { id: request.params.id } });
      if (!row) throw notFound("Invoice not found");
      if (row.matterId) await getMatterOrThrow(tx, ctx, row.matterId, "EDIT");
      if (row.status !== "DRAFT") throw badRequest("Only a draft invoice can be edited");
      const line = await tx.invoiceLine.findFirst({ where: { id: request.params.lineId, invoiceId: row.id } });
      if (!line) throw notFound("Line not found");
      if (line.timeEntryId) {
        await tx.timeEntry.update({ where: { id: line.timeEntryId }, data: { invoiceId: null } });
      }
      if (line.disbursementId) {
        await tx.disbursement.update({ where: { id: line.disbursementId }, data: { invoiceId: null } });
      }
      await tx.invoiceLine.delete({ where: { id: line.id } });
      await recalcInvoice(tx, row.id);
      await audit(tx, request, "INVOICE_LINE_REMOVED", "InvoiceLine", line.id, { invoiceId: row.id });
    });
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>("/api/invoices/:id/submit", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "billing:write");
    const invoice = await withTenant(ctx.tenantId, async (tx) => {
      const row = await tx.invoice.findFirst({ where: { id: request.params.id } });
      if (!row) throw notFound("Invoice not found");
      if (row.matterId) await getMatterOrThrow(tx, ctx, row.matterId, "EDIT");
      if (row.status !== "DRAFT") throw badRequest("Only a draft invoice can be submitted");
      const updated = await tx.invoice.update({ where: { id: row.id }, data: { status: "PENDING_APPROVAL" } });
      await audit(tx, request, "INVOICE_SUBMITTED", "Invoice", updated.id, {});
      return updated;
    });
    return { invoice };
  });

  app.post<{ Params: { id: string } }>("/api/invoices/:id/approve", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "billing:approve");
    const invoice = await withTenant(ctx.tenantId, async (tx) => {
      const row = await tx.invoice.findFirst({ where: { id: request.params.id } });
      if (!row) throw notFound("Invoice not found");
      if (row.matterId) await getMatterOrThrow(tx, ctx, row.matterId, "VIEW");
      if (row.status !== "PENDING_APPROVAL") throw badRequest("Invoice is not awaiting approval");
      assertNotSelfApproval(row.createdBy, ctx.userId);
      const updated = await tx.invoice.update({
        where: { id: row.id },
        data: { status: "APPROVED", approvedBy: ctx.userId, approvedAt: new Date() },
      });
      await audit(tx, request, "INVOICE_APPROVED", "Invoice", updated.id, {});
      return updated;
    });
    return { invoice };
  });

  app.post<{ Params: { id: string } }>("/api/invoices/:id/issue", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "billing:approve");
    const invoice = await withTenant(ctx.tenantId, async (tx) => {
      const row = await tx.invoice.findFirst({ where: { id: request.params.id }, include: { lines: true } });
      if (!row) throw notFound("Invoice not found");
      if (row.matterId) await getMatterOrThrow(tx, ctx, row.matterId, "VIEW");
      if (row.status !== "APPROVED") throw badRequest("Invoice must be approved before issue");
      const terms = Number(settingsOf(ctx.tenant.settings).paymentTermsDays ?? 14);
      const issueDate = new Date();
      const dueDate = row.dueDate ?? new Date(issueDate.getTime() + terms * 24 * 60 * 60 * 1000);
      const updated = await tx.invoice.update({
        where: { id: row.id },
        data: { status: "ISSUED", issueDate, dueDate, issuedAt: issueDate },
      });
      for (const line of row.lines) {
        if (line.timeEntryId) {
          await tx.timeEntry.update({ where: { id: line.timeEntryId }, data: { status: "BILLED" } });
        }
      }
      await audit(tx, request, "INVOICE_ISSUED", "Invoice", updated.id, {
        number: updated.number,
        totalToea: updated.totalToea,
      });
      return updated;
    });
    return { invoice };
  });

  app.post<{ Params: { id: string } }>("/api/invoices/:id/void", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "billing:approve");
    const body = parse(z.object({ reason: z.string().min(1).max(1000) }), request.body);
    const invoice = await withTenant(ctx.tenantId, async (tx) => {
      const row = await tx.invoice.findFirst({ where: { id: request.params.id }, include: { lines: true } });
      if (!row) throw notFound("Invoice not found");
      if (row.matterId) await getMatterOrThrow(tx, ctx, row.matterId, "VIEW");
      if (row.status === "VOID" || row.status === "PAID") throw badRequest("Invoice cannot be voided");
      if (row.amountPaidToea > 0) throw badRequest("Invoice has payments; issue a credit note instead");
      for (const line of row.lines) {
        if (line.timeEntryId) {
          await tx.timeEntry.update({ where: { id: line.timeEntryId }, data: { invoiceId: null, status: "APPROVED" } });
        }
        if (line.disbursementId) {
          await tx.disbursement.update({ where: { id: line.disbursementId }, data: { invoiceId: null } });
        }
      }
      const updated = await tx.invoice.update({
        where: { id: row.id },
        data: { status: "VOID", voidedAt: new Date(), notes: `${row.notes ? row.notes + "\n" : ""}Voided: ${body.reason}` },
      });
      await audit(tx, request, "INVOICE_VOIDED", "Invoice", updated.id, { reason: body.reason });
      return updated;
    });
    return { invoice };
  });

  app.post<{ Params: { id: string } }>("/api/invoices/:id/credit-note", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "billing:approve");
    const body = parse(z.object({ reason: z.string().min(1).max(1000) }), request.body);
    const result = await withTenant(ctx.tenantId, async (tx) => {
      const row = await tx.invoice.findFirst({ where: { id: request.params.id } });
      if (!row) throw notFound("Invoice not found");
      if (row.matterId) await getMatterOrThrow(tx, ctx, row.matterId, "VIEW");
      const created = await createCreditNote(tx, ctx, row.id, body.reason);
      await audit(tx, request, "CREDIT_NOTE_ISSUED", "Invoice", created.credit.id, {
        originalInvoiceId: row.id,
        totalToea: created.credit.totalToea,
      });
      return created;
    });
    return reply.code(201).send(result);
  });

  app.post<{ Params: { id: string } }>("/api/invoices/:id/offset", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "payment:write");
    const body = parse(
      z.object({
        source: z.enum(["RETAINER", "TRUST"]),
        amountToea: zPositiveMoney,
        retainerId: zUuid.optional(),
        trustAccountId: zUuid.optional(),
      }),
      request.body
    );
    const result = await withTenant(ctx.tenantId, async (tx) => {
      const invoice = await tx.invoice.findFirst({ where: { id: request.params.id } });
      if (!invoice) throw notFound("Invoice not found");
      if (invoice.matterId) await getMatterOrThrow(tx, ctx, invoice.matterId, "VIEW");
      if (!["ISSUED", "PARTIALLY_PAID"].includes(invoice.status)) throw badRequest("Only an issued invoice can be offset");
      if (body.amountToea > invoiceOutstanding(invoice)) throw badRequest("Amount exceeds the invoice balance");

      if (body.source === "RETAINER") {
        if (!body.retainerId) throw badRequest("retainerId is required");
        const payment = await applyRetainer(tx, ctx.tenantId, body.retainerId, invoice.id, body.amountToea, ctx.userId);
        await audit(tx, request, "INVOICE_OFFSET_RETAINER", "Invoice", invoice.id, {
          amountToea: body.amountToea,
          retainerId: body.retainerId,
          paymentId: payment.id,
        });
        return { mode: "APPLIED", payment };
      }

      if (!body.trustAccountId) throw badRequest("trustAccountId is required");
      const balance = await clientTrustBalance(tx, invoice.clientId, body.trustAccountId);
      if (balance < body.amountToea) throw badRequest("Insufficient client trust balance");
      const entry = await createTrustEntry(tx, ctx.tenantId, {
        trustAccountId: body.trustAccountId,
        clientId: invoice.clientId,
        matterId: invoice.matterId,
        type: "WITHDRAWAL",
        amountToea: body.amountToea,
        reference: `INVOICE:${invoice.id}`,
        description: `Payment of invoice ${invoice.number} from trust`,
        createdBy: ctx.userId,
      });
      await audit(tx, request, "INVOICE_OFFSET_TRUST_REQUESTED", "TrustLedgerEntry", entry.id, {
        invoiceId: invoice.id,
        amountToea: body.amountToea,
      });
      return { mode: "PENDING_TRUST_APPROVAL", entry };
    });
    return reply.code(201).send(result);
  });

  app.get("/api/payments", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "payment:read");
    const query = request.query as Record<string, unknown>;
    const payments = await withTenant(ctx.tenantId, (tx) =>
      tx.payment.findMany({
        where: { ...(query.clientId ? { clientId: String(query.clientId) } : {}) },
        include: { allocations: true },
        orderBy: { receivedAt: "desc" },
        take: 500,
      })
    );
    return { payments };
  });

  app.post("/api/payments", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "payment:write");
    const body = parse(
      z.object({
        clientId: zUuid,
        amountToea: zPositiveMoney,
        method: z.enum(METHODS),
        receivedAt: z.coerce.date().optional(),
        reference: z.string().max(120).optional(),
        notes: z.string().max(1000).optional(),
        allocations: z.array(z.object({ invoiceId: zUuid, amountToea: zPositiveMoney })).max(100).default([]),
      }),
      request.body
    );
    const payment = await withTenant(ctx.tenantId, async (tx) => {
      const client = await tx.client.findFirst({ where: { id: body.clientId } });
      if (!client) throw notFound("Client not found");
      const created = await recordPayment(tx, ctx.tenantId, {
        clientId: body.clientId,
        amountToea: body.amountToea,
        method: body.method,
        source: "CLIENT",
        receivedAt: body.receivedAt,
        reference: body.reference,
        notes: body.notes,
        allocations: body.allocations,
        createdBy: ctx.userId,
      });
      await audit(tx, request, "PAYMENT_RECEIVED", "Payment", created.id, {
        clientId: body.clientId,
        amountToea: body.amountToea,
        allocatedToea: created.allocatedToea,
      });
      return created;
    });
    return reply.code(201).send({ payment });
  });

  app.get("/api/retainers", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "billing:read");
    const query = request.query as Record<string, unknown>;
    const retainers = await withTenant(ctx.tenantId, (tx) =>
      tx.retainer.findMany({
        where: { ...(query.clientId ? { clientId: String(query.clientId) } : {}) },
        orderBy: { receivedAt: "desc" },
      })
    );
    return { retainers };
  });

  app.post("/api/retainers", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "payment:write");
    const body = parse(
      z.object({
        clientId: zUuid,
        matterId: zUuid.optional(),
        amountToea: zPositiveMoney,
        receivedAt: z.coerce.date().optional(),
        reference: z.string().max(120).optional(),
      }),
      request.body
    );
    const retainer = await withTenant(ctx.tenantId, async (tx) => {
      const client = await tx.client.findFirst({ where: { id: body.clientId } });
      if (!client) throw notFound("Client not found");
      if (body.matterId) await getMatterOrThrow(tx, ctx, body.matterId, "VIEW");
      const created = await tx.retainer.create({
        data: {
          tenantId: ctx.tenantId,
          clientId: body.clientId,
          matterId: body.matterId ?? null,
          amountToea: body.amountToea,
          balanceToea: body.amountToea,
          receivedAt: body.receivedAt ?? new Date(),
          reference: body.reference ?? null,
          createdBy: ctx.userId,
        },
      });
      await audit(tx, request, "RETAINER_RECEIVED", "Retainer", created.id, {
        clientId: body.clientId,
        amountToea: body.amountToea,
      });
      return created;
    });
    return reply.code(201).send({ retainer });
  });

  app.post<{ Params: { id: string } }>("/api/retainers/:id/apply", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "payment:write");
    const body = parse(z.object({ invoiceId: zUuid, amountToea: zPositiveMoney }), request.body);
    const result = await withTenant(ctx.tenantId, async (tx) => {
      const retainer = await tx.retainer.findFirst({ where: { id: request.params.id } });
      if (!retainer) throw notFound("Retainer not found");
      const payment = await applyRetainer(tx, ctx.tenantId, retainer.id, body.invoiceId, body.amountToea, ctx.userId);
      await audit(tx, request, "RETAINER_APPLIED", "Retainer", retainer.id, {
        invoiceId: body.invoiceId,
        amountToea: body.amountToea,
      });
      return payment;
    });
    return { payment: result };
  });

  app.get<{ Params: { clientId: string } }>("/api/billing/statements/:clientId", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "billing:read");
    const statement = await withTenant(ctx.tenantId, async (tx) => {
      const client = await tx.client.findFirst({ where: { id: request.params.clientId } });
      if (!client) throw notFound("Client not found");
      const [invoices, payments, retainers] = await Promise.all([
        tx.invoice.findMany({ where: { clientId: client.id }, orderBy: { createdAt: "desc" } }),
        tx.payment.findMany({ where: { clientId: client.id }, orderBy: { receivedAt: "desc" } }),
        tx.retainer.findMany({ where: { clientId: client.id } }),
      ]);
      const trustRows = await tx.$queryRaw<{ balance: bigint }[]>`
        SELECT COALESCE(SUM("direction" * "amountToea"), 0)::bigint AS balance
        FROM "TrustLedgerEntry" WHERE "clientId" = ${client.id}::uuid AND "status" = 'POSTED'
      `;
      const outstanding = invoices.reduce((sum, i) => sum + invoiceOutstanding(i), 0);
      return {
        client,
        invoices: invoices.map((i) => ({ ...i, outstandingToea: invoiceOutstanding(i) })),
        payments,
        retainers,
        totals: {
          outstandingToea: outstanding,
          trustBalanceToea: Number(trustRows[0]?.balance ?? 0),
          retainerBalanceToea: retainers.reduce((sum, r) => sum + r.balanceToea, 0),
        },
      };
    });
    return statement;
  });

  app.get("/api/debtors/ageing", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "billing:read");
    const rows = await withTenant(ctx.tenantId, (tx) => debtorAgeing(tx));
    if ((request.query as Record<string, unknown>).format === "csv") {
      reply.header("content-type", "text/csv; charset=utf-8");
      reply.header("content-disposition", "attachment; filename=debtor-ageing.csv");
      return csv(rows as unknown as Record<string, unknown>[]);
    }
    const buckets = rows.reduce<Record<string, number>>((acc, row) => {
      acc[row.bucket] = (acc[row.bucket] ?? 0) + row.outstandingToea;
      return acc;
    }, {});
    return { rows, buckets, totalOutstandingToea: rows.reduce((sum, r) => sum + r.outstandingToea, 0) };
  });
}

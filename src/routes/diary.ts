import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { withTenant } from "../lib/tenant-db";
import { requireAuth } from "../lib/auth";
import { assertPermission } from "../lib/permissions";
import { getMatterOrThrow, visibleMatterIds } from "../lib/access";
import { badRequest, notFound } from "../lib/errors";
import { parse, zUuid } from "../lib/validation";
import { audit, notify } from "./helpers";

const DIARY_TYPES = ["HEARING", "FILING_DEADLINE", "LIMITATION_DEADLINE", "MEETING", "REMINDER", "OTHER"] as const;
const DIARY_STATUSES = ["SCHEDULED", "COMPLETED", "ADJOURNED", "CANCELLED", "MISSED"] as const;

export async function registerDiaryRoutes(app: FastifyInstance) {
  app.get("/api/diary", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "diary:read");
    const q = request.query as Record<string, unknown>;
    const ids = await withTenant(ctx.tenantId, (tx) => visibleMatterIds(tx, ctx));
    const from = q.from ? new Date(String(q.from)) : undefined;
    const to = q.to ? new Date(String(q.to)) : undefined;
    const entries = await withTenant(ctx.tenantId, (tx) =>
      tx.courtDiaryEntry.findMany({
        where: {
          ...(ids === null ? {} : { OR: [{ matterId: { in: ids } }, { matterId: null }] }),
          ...(q.matterId ? { matterId: String(q.matterId) } : {}),
          ...(q.type ? { type: String(q.type) as never } : {}),
          ...(q.status ? { status: String(q.status) as never } : {}),
          ...(from || to ? { scheduledAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } } : {}),
        },
        orderBy: { scheduledAt: "asc" },
        take: 500,
      })
    );
    return { entries };
  });

  app.post("/api/diary", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "diary:write");
    const body = parse(
      z.object({
        matterId: zUuid.optional(),
        courtId: zUuid.optional(),
        type: z.enum(DIARY_TYPES),
        title: z.string().min(1).max(240),
        scheduledAt: z.coerce.date(),
        location: z.string().max(240).optional(),
        reminderAt: z.coerce.date().optional(),
        notes: z.string().max(4000).optional(),
      }),
      request.body
    );
    const entry = await withTenant(ctx.tenantId, async (tx) => {
      if (body.matterId) await getMatterOrThrow(tx, ctx, body.matterId, "VIEW");
      const created = await tx.courtDiaryEntry.create({
        data: {
          tenantId: ctx.tenantId,
          matterId: body.matterId ?? null,
          courtId: body.courtId ?? null,
          type: body.type,
          title: body.title,
          scheduledAt: body.scheduledAt,
          location: body.location ?? null,
          reminderAt: body.reminderAt ?? null,
          notes: body.notes ?? null,
          createdBy: ctx.userId,
        },
      });
      await audit(tx, request, "DIARY_ENTRY_CREATED", "CourtDiaryEntry", created.id, {
        matterId: body.matterId ?? null,
        type: body.type,
        scheduledAt: body.scheduledAt.toISOString(),
      });
      return created;
    });
    return reply.code(201).send({ entry });
  });

  app.patch<{ Params: { id: string } }>("/api/diary/:id", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "diary:write");
    const body = parse(
      z.object({
        title: z.string().min(1).max(240).optional(),
        scheduledAt: z.coerce.date().optional(),
        location: z.string().max(240).nullable().optional(),
        status: z.enum(DIARY_STATUSES).optional(),
        reminderAt: z.coerce.date().nullable().optional(),
        notes: z.string().max(4000).nullable().optional(),
      }),
      request.body
    );
    const entry = await withTenant(ctx.tenantId, async (tx) => {
      const existing = await tx.courtDiaryEntry.findFirst({ where: { id: request.params.id } });
      if (!existing) throw notFound("Diary entry not found");
      if (existing.matterId) await getMatterOrThrow(tx, ctx, existing.matterId, "VIEW");
      const updated = await tx.courtDiaryEntry.update({ where: { id: existing.id }, data: body });
      await audit(tx, request, "DIARY_ENTRY_UPDATED", "CourtDiaryEntry", updated.id, body);
      return updated;
    });
    return { entry };
  });

  app.post<{ Params: { id: string } }>("/api/diary/:id/adjourn", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "diary:write");
    const body = parse(
      z.object({ scheduledAt: z.coerce.date(), reason: z.string().min(1).max(2000), location: z.string().max(240).optional() }),
      request.body
    );
    const result = await withTenant(ctx.tenantId, async (tx) => {
      const existing = await tx.courtDiaryEntry.findFirst({ where: { id: request.params.id } });
      if (!existing) throw notFound("Diary entry not found");
      if (existing.status !== "SCHEDULED") throw badRequest("Only a scheduled entry can be adjourned");
      if (body.scheduledAt <= existing.scheduledAt) throw badRequest("The new date must be after the original date");
      if (existing.matterId) await getMatterOrThrow(tx, ctx, existing.matterId, "VIEW");
      const original = await tx.courtDiaryEntry.update({
        where: { id: existing.id },
        data: {
          status: "ADJOURNED",
          adjournedTo: body.scheduledAt,
          notes: `${existing.notes ? existing.notes + "\n" : ""}Adjourned: ${body.reason}`,
        },
      });
      const replacement = await tx.courtDiaryEntry.create({
        data: {
          tenantId: ctx.tenantId,
          matterId: existing.matterId,
          courtId: existing.courtId,
          type: existing.type,
          title: existing.title,
          scheduledAt: body.scheduledAt,
          location: body.location ?? existing.location,
          reminderAt: body.scheduledAt,
          notes: `Adjourned from ${existing.scheduledAt.toISOString()}: ${body.reason}`,
          createdBy: ctx.userId,
        },
      });
      await audit(tx, request, "DIARY_ENTRY_ADJOURNED", "CourtDiaryEntry", original.id, {
        replacementId: replacement.id,
        reason: body.reason,
      });
      return { original, replacement };
    });
    return reply.code(201).send(result);
  });

  app.get("/api/diary/reminders/due", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "diary:read");
    const entries = await withTenant(ctx.tenantId, (tx) =>
      tx.courtDiaryEntry.findMany({
        where: { status: "SCHEDULED", reminderAt: { lte: new Date() } },
        orderBy: { reminderAt: "asc" },
        take: 200,
      })
    );
    return { entries };
  });

  app.post("/api/diary/run-reminders", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "diary:write");
    const result = await withTenant(ctx.tenantId, async (tx) => {
      const due = await tx.courtDiaryEntry.findMany({
        where: { status: "SCHEDULED", reminderAt: { lte: new Date() }, escalatedAt: null },
        take: 200,
      });
      let notified = 0;
      for (const entry of due) {
        const recipients = new Set<string>();
        if (entry.matterId) {
          const matter = await tx.matter.findFirst({ where: { id: entry.matterId } });
          if (matter?.responsibleLawyerId) recipients.add(matter.responsibleLawyerId);
          const assigned = await tx.matterLawyer.findMany({ where: { matterId: entry.matterId } });
          for (const a of assigned) recipients.add(a.userId);
        }
        if (recipients.size === 0 && ctx.userId) recipients.add(ctx.userId);
        for (const userId of recipients) {
          await notify(tx, {
            tenantId: ctx.tenantId,
            userId,
            type: "DEADLINE",
            title: `Reminder: ${entry.title}`,
            body: `Scheduled ${entry.scheduledAt.toISOString()}`,
            link: entry.matterId ? `#/matters/${entry.matterId}` : "#/diary",
          });
          notified += 1;
        }
        await tx.courtDiaryEntry.update({ where: { id: entry.id }, data: { escalatedAt: new Date() } });
      }
      await audit(tx, request, "DIARY_REMINDERS_RUN", "CourtDiaryEntry", null, { entries: due.length, notifications: notified });
      return { entries: due.length, notifications: notified };
    });
    return result;
  });
}

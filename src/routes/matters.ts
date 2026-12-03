import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma, withTenant } from "../lib/tenant-db";
import { requireAuth } from "../lib/auth";
import { assertPermission } from "../lib/permissions";
import { assertWithinLimit, getMatterOrThrow, visibleMatterIds } from "../lib/access";
import { badRequest, conflict, forbidden, notFound } from "../lib/errors";
import { parse, zUuid } from "../lib/validation";
import { audit, notify, paging, skipTake, toJson } from "./helpers";
import { conflictMatches, resultFor } from "../services/conflicts";
import { formatNumber, nextSequence, referenceFormat } from "../lib/sequence";

const MATTER_STATUSES = ["DRAFT", "OPEN", "ON_HOLD", "CLOSED", "ARCHIVED"] as const;
const PRIORITIES = ["LOW", "NORMAL", "HIGH", "URGENT"] as const;
const ARRANGEMENTS = ["HOURLY", "FIXED", "RETAINER", "PRO_BONO"] as const;
const PARTY_ROLES = ["CLIENT", "OPPOSING_PARTY", "OPPOSING_COUNSEL", "WITNESS", "OTHER"] as const;

const createSchema = z.object({
  clientId: zUuid,
  title: z.string().trim().min(2).max(240),
  description: z.string().max(8000).optional(),
  caseTypeId: zUuid.optional(),
  status: z.enum(["DRAFT", "OPEN"]).optional(),
  priority: z.enum(PRIORITIES).optional(),
  billingArrangement: z.enum(ARRANGEMENTS).optional(),
  fixedFeeToea: z.number().int().min(0).max(2_147_483_647).optional(),
  retainerToea: z.number().int().min(0).max(2_147_483_647).optional(),
  courtId: zUuid.optional(),
  jurisdiction: z.string().max(160).optional(),
  opposingParty: z.string().max(240).optional(),
  opposingCounsel: z.string().max(240).optional(),
  responsibleLawyerId: zUuid.optional(),
  parties: z
    .array(z.object({ name: z.string().min(1).max(240), role: z.enum(PARTY_ROLES), contactInfo: z.string().max(300).optional() }))
    .max(50)
    .optional(),
  lawyers: z.array(z.object({ userId: zUuid, role: z.enum(["RESPONSIBLE", "ASSISTANT"]).optional() })).max(30).optional(),
  access: z.array(z.object({ userId: zUuid, accessLevel: z.enum(["VIEW", "EDIT", "MANAGE"]) })).max(50).optional(),
  overrideConflict: z.boolean().optional(),
  overrideReason: z.string().max(1000).optional(),
});

async function enrichMatter(matterId: string, tenantId: string) {
  return withTenant(tenantId, async (tx) => {
    const matter = await tx.matter.findFirst({
      where: { id: matterId },
      include: {
        client: true,
        tasks: { orderBy: { createdAt: "desc" } },
        milestones: { orderBy: { dueAt: "asc" } },
        parties: true,
        lawyers: true,
        notes: { orderBy: { createdAt: "desc" } },
        diaryEntries: { orderBy: { scheduledAt: "asc" } },
        files: { orderBy: { createdAt: "desc" } },
        timeEntries: { orderBy: { date: "desc" }, take: 200 },
        disbursements: { orderBy: { date: "desc" }, take: 200 },
        invoices: { orderBy: { createdAt: "desc" } },
        ethicalWalls: { orderBy: { createdAt: "desc" } },
        closureItems: { orderBy: { createdAt: "asc" } },
        litigationEvents: { orderBy: { eventDate: "desc" } },
      },
    });
    if (!matter) throw notFound("Matter not found");
    const userIds = [
      ...new Set([
        ...matter.lawyers.map((l) => l.userId),
        ...matter.tasks.map((t) => t.assigneeId).filter((v): v is string => Boolean(v)),
        ...matter.notes.map((n) => n.createdBy).filter((v): v is string => Boolean(v)),
      ]),
    ];
    const users = await prisma.user.findMany({
      where: { id: { in: userIds } },
      select: { id: true, name: true, email: true },
    });
    const userMap = new Map(users.map((u) => [u.id, u]));
    return {
      ...matter,
      lawyers: matter.lawyers.map((l) => ({ ...l, user: userMap.get(l.userId) ?? null })),
      tasks: matter.tasks.map((t) => ({ ...t, assignee: t.assigneeId ? userMap.get(t.assigneeId) ?? null : null })),
      notes: matter.notes.map((n) => ({ ...n, author: n.createdBy ? userMap.get(n.createdBy) ?? null : null })),
    };
  });
}

export async function registerMatterRoutes(app: FastifyInstance) {
  app.get("/api/matters", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "matter:read");
    const q = paging(request.query);
    const query = request.query as Record<string, unknown>;
    const ids = await withTenant(ctx.tenantId, (tx) => visibleMatterIds(tx, ctx));
    const matters = await withTenant(ctx.tenantId, (tx) =>
      tx.matter.findMany({
        where: {
          ...(ids === null ? {} : { id: { in: ids } }),
          ...(query.status ? { status: String(query.status) as never } : {}),
          ...(query.clientId ? { clientId: String(query.clientId) } : {}),
          ...(query.priority ? { priority: String(query.priority) as never } : {}),
          ...(q.q
            ? { OR: [{ title: { contains: q.q, mode: "insensitive" } }, { reference: { contains: q.q, mode: "insensitive" } }] }
            : {}),
        },
        include: { client: { select: { id: true, name: true, type: true } } },
        orderBy: { createdAt: "desc" },
        ...skipTake(q),
      })
    );
    return { matters };
  });

  app.post("/api/matters", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "matter:write");
    const body = parse(createSchema, request.body);

    await withTenant(ctx.tenantId, (tx) => assertWithinLimit(tx, ctx.tenantId, "MATTERS"));

    const outcome = await withTenant(ctx.tenantId, async (tx) => {
      const client = await tx.client.findFirst({ where: { id: body.clientId } });
      if (!client) throw notFound("Client not found");

      const conflictQuery = body.opposingParty ?? body.title;
      const matches = await conflictMatches(tx, conflictQuery, client.id);
      const result = resultFor(matches, conflictQuery);
      if (result === "CONFLICT" && !body.overrideConflict) {
        return { blocked: true as const, result, matches };
      }
      if (body.overrideConflict) {
        if (!body.overrideReason) throw badRequest("An override reason is required");
        if (ctx.role !== "ADMIN" && ctx.role !== "PARTNER") {
          throw badRequest("Only a partner or administrator can override a conflict");
        }
      }

      const seq = await nextSequence(tx, ctx.tenantId, "matter");
      const reference = formatNumber(referenceFormat(ctx.tenant.settings), seq);
      const status = body.status ?? "DRAFT";
      const matter = await tx.matter.create({
        data: {
          tenantId: ctx.tenantId,
          reference,
          clientId: client.id,
          title: body.title,
          description: body.description ?? null,
          caseTypeId: body.caseTypeId ?? null,
          status,
          priority: body.priority ?? "NORMAL",
          billingArrangement: body.billingArrangement ?? "HOURLY",
          fixedFeeToea: body.fixedFeeToea ?? null,
          retainerToea: body.retainerToea ?? null,
          courtId: body.courtId ?? null,
          jurisdiction: body.jurisdiction ?? null,
          opposingParty: body.opposingParty ?? null,
          opposingCounsel: body.opposingCounsel ?? null,
          responsibleLawyerId: body.responsibleLawyerId ?? ctx.userId,
          openedAt: status === "OPEN" ? new Date() : null,
          createdBy: ctx.userId,
        },
      });
      if (body.parties?.length) {
        await tx.matterParty.createMany({
          data: body.parties.map((p) => ({
            tenantId: ctx.tenantId,
            matterId: matter.id,
            name: p.name,
            role: p.role,
            contactInfo: p.contactInfo ?? null,
          })),
        });
      }
      const lawyerIds = new Set<string>();
      if (matter.responsibleLawyerId) lawyerIds.add(matter.responsibleLawyerId);
      for (const l of body.lawyers ?? []) lawyerIds.add(l.userId);
      for (const userId of lawyerIds) {
        await tx.matterLawyer.create({
          data: {
            tenantId: ctx.tenantId,
            matterId: matter.id,
            userId,
            role: userId === matter.responsibleLawyerId ? "RESPONSIBLE" : "ASSISTANT",
          },
        });
      }
      for (const a of body.access ?? []) {
        await tx.matterAccess.create({
          data: { tenantId: ctx.tenantId, matterId: matter.id, userId: a.userId, accessLevel: a.accessLevel },
        });
      }
      await tx.conflictCheck.create({
        data: {
          tenantId: ctx.tenantId,
          clientId: client.id,
          matterId: matter.id,
          query: conflictQuery,
          result: body.overrideConflict ? "WAIVED" : result,
          matches: toJson(matches),
          checkedBy: ctx.userId,
          notes: body.overrideReason ?? null,
        },
      });
      await audit(tx, request, "MATTER_OPENED", "Matter", matter.id, {
        reference,
        title: body.title,
        clientId: client.id,
        conflictResult: body.overrideConflict ? "WAIVED" : result,
      });
      return { blocked: false as const, matter, result, matches };
    });

    if (outcome.blocked) {
      return reply.code(409).send({
        error: "Potential conflict of interest detected",
        code: "CONFLICT",
        result: outcome.result,
        matches: outcome.matches,
      });
    }
    return reply.code(201).send({
      matter: await enrichMatter(outcome.matter.id, ctx.tenantId),
      conflict: { result: outcome.result, matches: outcome.matches },
    });
  });

  app.get<{ Params: { id: string } }>("/api/matters/:id", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "matter:read");
    await withTenant(ctx.tenantId, (tx) => getMatterOrThrow(tx, ctx, request.params.id, "VIEW"));
    return { matter: await enrichMatter(request.params.id, ctx.tenantId) };
  });

  app.patch<{ Params: { id: string } }>("/api/matters/:id", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "matter:write");
    const body = parse(
      z.object({
        title: z.string().trim().min(2).max(240).optional(),
        description: z.string().max(8000).optional(),
        caseTypeId: zUuid.nullable().optional(),
        status: z.enum(["DRAFT", "OPEN", "ON_HOLD", "ARCHIVED"]).optional(),
        priority: z.enum(PRIORITIES).optional(),
        billingArrangement: z.enum(ARRANGEMENTS).optional(),
        fixedFeeToea: z.number().int().min(0).max(2_147_483_647).nullable().optional(),
        retainerToea: z.number().int().min(0).max(2_147_483_647).nullable().optional(),
        courtId: zUuid.nullable().optional(),
        jurisdiction: z.string().max(160).nullable().optional(),
        opposingParty: z.string().max(240).nullable().optional(),
        opposingCounsel: z.string().max(240).nullable().optional(),
        responsibleLawyerId: zUuid.nullable().optional(),
      }),
      request.body
    );
    const matter = await withTenant(ctx.tenantId, async (tx) => {
      await getMatterOrThrow(tx, ctx, request.params.id, "EDIT");
      const updated = await tx.matter.update({
        where: { id: request.params.id },
        data: { ...body, openedAt: body.status === "OPEN" ? new Date() : undefined },
      });
      await audit(tx, request, "MATTER_UPDATED", "Matter", updated.id, body);
      return updated;
    });
    return { matter };
  });

  app.post<{ Params: { id: string } }>("/api/matters/:id/close", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "matter:close");
    const body = parse(z.object({ summary: z.string().min(1).max(4000) }), request.body);
    const matter = await withTenant(ctx.tenantId, async (tx) => {
      const existing = await getMatterOrThrow(tx, ctx, request.params.id, "MANAGE");
      if (existing.status === "CLOSED") throw badRequest("Matter is already closed");
      const incomplete = await tx.matterClosureItem.findMany({
        where: { matterId: existing.id, required: true, completedAt: null },
        select: { label: true },
      });
      if (incomplete.length > 0) {
        throw badRequest(
          `Complete the required closure checklist before closing: ${incomplete.map((i) => i.label).join(", ")}`
        );
      }
      const updated = await tx.matter.update({
        where: { id: existing.id },
        data: { status: "CLOSED", closedAt: new Date(), closureSummary: body.summary },
      });
      await audit(tx, request, "MATTER_CLOSED", "Matter", updated.id, { summary: body.summary });
      return updated;
    });
    return { matter };
  });

  app.post<{ Params: { id: string } }>("/api/matters/:id/reopen", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "matter:close");
    const matter = await withTenant(ctx.tenantId, async (tx) => {
      const existing = await getMatterOrThrow(tx, ctx, request.params.id, "MANAGE");
      if (existing.status !== "CLOSED") throw badRequest("Matter is not closed");
      const updated = await tx.matter.update({
        where: { id: existing.id },
        data: { status: "OPEN", closedAt: null, closureSummary: null },
      });
      await audit(tx, request, "MATTER_REOPENED", "Matter", updated.id, {});
      return updated;
    });
    return { matter };
  });

  app.post<{ Params: { id: string } }>("/api/matters/:id/tasks", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "matter:write");
    const body = parse(
      z.object({
        title: z.string().min(1).max(240),
        description: z.string().max(4000).optional(),
        assigneeId: zUuid.optional(),
        dueAt: z.coerce.date().optional(),
        priority: z.enum(PRIORITIES).optional(),
      }),
      request.body
    );
    const task = await withTenant(ctx.tenantId, async (tx) => {
      const matter = await getMatterOrThrow(tx, ctx, request.params.id, "EDIT");
      const created = await tx.matterTask.create({
        data: {
          tenantId: ctx.tenantId,
          matterId: matter.id,
          title: body.title,
          description: body.description ?? null,
          assigneeId: body.assigneeId ?? null,
          dueAt: body.dueAt ?? null,
          priority: body.priority ?? "NORMAL",
          createdBy: ctx.userId,
        },
      });
      if (body.assigneeId) {
        await notify(tx, {
          tenantId: ctx.tenantId,
          userId: body.assigneeId,
          type: "ASSIGNMENT",
          title: `Task assigned: ${body.title}`,
          body: `Matter ${matter.reference}`,
          link: `#/matters/${matter.id}`,
        });
      }
      await audit(tx, request, "TASK_CREATED", "MatterTask", created.id, { matterId: matter.id, title: body.title });
      return created;
    });
    return reply.code(201).send({ task });
  });

  app.patch<{ Params: { id: string } }>("/api/tasks/:id", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "matter:write");
    const body = parse(
      z.object({
        title: z.string().min(1).max(240).optional(),
        status: z.enum(["TODO", "IN_PROGRESS", "DONE", "CANCELLED"]).optional(),
        assigneeId: zUuid.nullable().optional(),
        dueAt: z.coerce.date().nullable().optional(),
        priority: z.enum(PRIORITIES).optional(),
      }),
      request.body
    );
    const task = await withTenant(ctx.tenantId, async (tx) => {
      const existing = await tx.matterTask.findFirst({ where: { id: request.params.id } });
      if (!existing) throw notFound("Task not found");
      await getMatterOrThrow(tx, ctx, existing.matterId, "EDIT");
      const updated = await tx.matterTask.update({ where: { id: existing.id }, data: body });
      await audit(tx, request, "TASK_UPDATED", "MatterTask", updated.id, body);
      return updated;
    });
    return { task };
  });

  app.get("/api/tasks", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "matter:read");
    const ids = await withTenant(ctx.tenantId, (tx) => visibleMatterIds(tx, ctx));
    const tasks = await withTenant(ctx.tenantId, (tx) =>
      tx.matterTask.findMany({
        where: {
          ...(ids === null ? {} : { matterId: { in: ids } }),
          ...(ctx.userId ? { assigneeId: ctx.userId } : {}),
          status: { in: ["TODO", "IN_PROGRESS"] },
        },
        include: { matter: { select: { id: true, reference: true, title: true } } },
        orderBy: [{ dueAt: "asc" }, { createdAt: "desc" }],
        take: 200,
      })
    );
    return { tasks };
  });

  app.post<{ Params: { id: string } }>("/api/matters/:id/milestones", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "matter:write");
    const body = parse(
      z.object({ name: z.string().min(1).max(200), dueAt: z.coerce.date().optional() }),
      request.body
    );
    const milestone = await withTenant(ctx.tenantId, async (tx) => {
      const matter = await getMatterOrThrow(tx, ctx, request.params.id, "EDIT");
      const created = await tx.matterMilestone.create({
        data: { tenantId: ctx.tenantId, matterId: matter.id, name: body.name, dueAt: body.dueAt ?? null },
      });
      await audit(tx, request, "MILESTONE_CREATED", "MatterMilestone", created.id, { matterId: matter.id, name: body.name });
      return created;
    });
    return reply.code(201).send({ milestone });
  });

  app.patch<{ Params: { id: string } }>("/api/milestones/:id", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "matter:write");
    const body = parse(
      z.object({ name: z.string().min(1).max(200).optional(), dueAt: z.coerce.date().nullable().optional(), completed: z.boolean().optional() }),
      request.body
    );
    const milestone = await withTenant(ctx.tenantId, async (tx) => {
      const existing = await tx.matterMilestone.findFirst({ where: { id: request.params.id } });
      if (!existing) throw notFound("Milestone not found");
      await getMatterOrThrow(tx, ctx, existing.matterId, "EDIT");
      const updated = await tx.matterMilestone.update({
        where: { id: existing.id },
        data: {
          name: body.name,
          dueAt: body.dueAt,
          completedAt: body.completed === undefined ? undefined : body.completed ? new Date() : null,
        },
      });
      await audit(tx, request, "MILESTONE_UPDATED", "MatterMilestone", updated.id, body);
      return updated;
    });
    return { milestone };
  });

  app.post<{ Params: { id: string } }>("/api/matters/:id/notes", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "matter:write");
    const body = parse(
      z.object({ body: z.string().min(1).max(8000), visibility: z.enum(["INTERNAL", "CLIENT"]).optional() }),
      request.body
    );
    const note = await withTenant(ctx.tenantId, async (tx) => {
      const matter = await getMatterOrThrow(tx, ctx, request.params.id, "EDIT");
      const created = await tx.matterNote.create({
        data: {
          tenantId: ctx.tenantId,
          matterId: matter.id,
          body: body.body,
          visibility: body.visibility ?? "INTERNAL",
          createdBy: ctx.userId,
        },
      });
      await audit(tx, request, "NOTE_ADDED", "MatterNote", created.id, { matterId: matter.id });
      return created;
    });
    return reply.code(201).send({ note });
  });

  app.post<{ Params: { id: string } }>("/api/matters/:id/parties", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "matter:write");
    const body = parse(
      z.object({ name: z.string().min(1).max(240), role: z.enum(PARTY_ROLES), contactInfo: z.string().max(300).optional() }),
      request.body
    );
    const party = await withTenant(ctx.tenantId, async (tx) => {
      const matter = await getMatterOrThrow(tx, ctx, request.params.id, "EDIT");
      const created = await tx.matterParty.create({
        data: { tenantId: ctx.tenantId, matterId: matter.id, name: body.name, role: body.role, contactInfo: body.contactInfo ?? null },
      });
      await audit(tx, request, "PARTY_ADDED", "MatterParty", created.id, { matterId: matter.id, name: body.name, role: body.role });
      return created;
    });
    return reply.code(201).send({ party });
  });

  app.post<{ Params: { id: string } }>("/api/matters/:id/lawyers", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "matter:write");
    const body = parse(
      z.object({ userId: zUuid, role: z.enum(["RESPONSIBLE", "ASSISTANT"]).optional() }),
      request.body
    );
    const assignment = await withTenant(ctx.tenantId, async (tx) => {
      const matter = await getMatterOrThrow(tx, ctx, request.params.id, "MANAGE");
      const membership = await tx.membership.findFirst({ where: { userId: body.userId, active: true } });
      if (!membership) throw notFound("User is not a member of this firm");
      if (body.role === "RESPONSIBLE") {
        await tx.matter.update({ where: { id: matter.id }, data: { responsibleLawyerId: body.userId } });
      }
      const created = await tx.matterLawyer.create({
        data: { tenantId: ctx.tenantId, matterId: matter.id, userId: body.userId, role: body.role ?? "ASSISTANT" },
      });
      await audit(tx, request, "MATTER_LAWYER_ADDED", "MatterLawyer", created.id, { matterId: matter.id, userId: body.userId });
      return created;
    });
    return reply.code(201).send({ assignment });
  });

  app.delete<{ Params: { id: string; userId: string } }>("/api/matters/:id/lawyers/:userId", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "matter:write");
    await withTenant(ctx.tenantId, async (tx) => {
      const matter = await getMatterOrThrow(tx, ctx, request.params.id, "MANAGE");
      await tx.matterLawyer.deleteMany({ where: { matterId: matter.id, userId: request.params.userId } });
      await audit(tx, request, "MATTER_LAWYER_REMOVED", "MatterLawyer", null, { matterId: matter.id, userId: request.params.userId });
    });
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>("/api/matters/:id/relations", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "matter:write");
    const body = parse(z.object({ relatedMatterId: zUuid, type: z.string().max(60).optional() }), request.body);
    const relation = await withTenant(ctx.tenantId, async (tx) => {
      const matter = await getMatterOrThrow(tx, ctx, request.params.id, "EDIT");
      await getMatterOrThrow(tx, ctx, body.relatedMatterId, "VIEW");
      const created = await tx.matterRelation.create({
        data: { tenantId: ctx.tenantId, matterId: matter.id, relatedMatterId: body.relatedMatterId, type: body.type ?? "RELATED" },
      });
      await audit(tx, request, "MATTER_RELATED", "MatterRelation", created.id, { matterId: matter.id, relatedMatterId: body.relatedMatterId });
      return created;
    });
    return reply.code(201).send({ relation });
  });

  app.post<{ Params: { id: string } }>("/api/matters/:id/access", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "matter:write");
    const body = parse(
      z.object({ userId: zUuid, accessLevel: z.enum(["VIEW", "EDIT", "MANAGE"]) }),
      request.body
    );
    const access = await withTenant(ctx.tenantId, async (tx) => {
      const matter = await getMatterOrThrow(tx, ctx, request.params.id, "MANAGE");
      const created = await tx.matterAccess.upsert({
        where: { tenantId_matterId_userId: { tenantId: ctx.tenantId, matterId: matter.id, userId: body.userId } },
        create: { tenantId: ctx.tenantId, matterId: matter.id, userId: body.userId, accessLevel: body.accessLevel },
        update: { accessLevel: body.accessLevel },
      });
      await audit(tx, request, "MATTER_ACCESS_GRANTED", "MatterAccess", created.id, {
        matterId: matter.id,
        userId: body.userId,
        accessLevel: body.accessLevel,
      });
      return created;
    });
    return reply.code(201).send({ access });
  });

  app.post<{ Params: { id: string } }>("/api/matters/:id/conflict-check", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "conflict:check");
    const body = parse(z.object({ query: z.string().max(300).optional() }), request.body);
    const check = await withTenant(ctx.tenantId, async (tx) => {
      const matter = await getMatterOrThrow(tx, ctx, request.params.id, "VIEW");
      const query = body.query?.trim() || [matter.opposingParty, matter.title].filter(Boolean).join(" ");
      const matches = await conflictMatches(tx, query);
      const result = resultFor(matches, query);
      const created = await tx.conflictCheck.create({
        data: {
          tenantId: ctx.tenantId,
          clientId: matter.clientId,
          matterId: matter.id,
          query,
          result,
          matches: toJson(matches),
          checkedBy: ctx.userId,
        },
      });
      await audit(tx, request, "CONFLICT_CHECKED", "ConflictCheck", created.id, { matterId: matter.id, result });
      return { id: created.id, result, matches };
    });
    return reply.code(201).send({ check });
  });

  app.get<{ Params: { id: string } }>("/api/matters/:id/ethical-walls", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "matter:read");
    return withTenant(ctx.tenantId, async (tx) => {
      await getMatterOrThrow(tx, ctx, request.params.id, "VIEW");
      const walls = await tx.matterEthicalWall.findMany({
        where: { matterId: request.params.id },
        orderBy: { createdAt: "desc" },
      });
      return { walls };
    });
  });

  app.post<{ Params: { id: string } }>("/api/matters/:id/ethical-walls", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "matter:write");
    if (ctx.role !== "ADMIN" && ctx.role !== "PARTNER") {
      throw forbidden("Only a partner or administrator can create an ethical wall");
    }
    const body = parse(z.object({ userId: zUuid, reason: z.string().min(3).max(1000) }), request.body);
    const wall = await withTenant(ctx.tenantId, async (tx) => {
      const matter = await getMatterOrThrow(tx, ctx, request.params.id, "MANAGE");
      const membership = await tx.membership.findFirst({ where: { userId: body.userId, active: true } });
      if (!membership) throw notFound("User is not a member of this firm");
      if (body.userId === ctx.userId) throw badRequest("You cannot wall yourself from a matter you manage");
      const created = await tx.matterEthicalWall.upsert({
        where: {
          tenantId_matterId_userId: {
            tenantId: ctx.tenantId,
            matterId: matter.id,
            userId: body.userId,
          },
        },
        create: {
          tenantId: ctx.tenantId,
          matterId: matter.id,
          userId: body.userId,
          reason: body.reason,
          createdBy: ctx.userId,
        },
        update: { reason: body.reason, createdBy: ctx.userId },
      });
      await tx.matterLawyer.deleteMany({ where: { matterId: matter.id, userId: body.userId } });
      await tx.matterAccess.deleteMany({ where: { matterId: matter.id, userId: body.userId } });
      await audit(tx, request, "ETHICAL_WALL_CREATED", "MatterEthicalWall", created.id, {
        matterId: matter.id,
        userId: body.userId,
        reason: body.reason,
      });
      return created;
    });
    return reply.code(201).send({ wall });
  });

  app.delete<{ Params: { id: string; userId: string } }>(
    "/api/matters/:id/ethical-walls/:userId",
    async (request) => {
      const ctx = requireAuth(request);
      assertPermission(ctx, "matter:write");
      if (ctx.role !== "ADMIN" && ctx.role !== "PARTNER") {
        throw forbidden("Only a partner or administrator can remove an ethical wall");
      }
      await withTenant(ctx.tenantId, async (tx) => {
        const matter = await getMatterOrThrow(tx, ctx, request.params.id, "MANAGE");
        await tx.matterEthicalWall.deleteMany({
          where: { matterId: matter.id, userId: request.params.userId },
        });
        await audit(tx, request, "ETHICAL_WALL_REMOVED", "MatterEthicalWall", null, {
          matterId: matter.id,
          userId: request.params.userId,
        });
      });
      return { ok: true };
    }
  );

  app.get<{ Params: { id: string } }>("/api/matters/:id/litigation", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "matter:read");
    return withTenant(ctx.tenantId, async (tx) => {
      await getMatterOrThrow(tx, ctx, request.params.id, "VIEW");
      const events = await tx.litigationEvent.findMany({
        where: { matterId: request.params.id },
        orderBy: { eventDate: "desc" },
      });
      return { events };
    });
  });

  app.post<{ Params: { id: string } }>("/api/matters/:id/litigation", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "matter:write");
    const body = parse(
      z.object({
        eventDate: z.coerce.date(),
        eventType: z.string().min(1).max(80),
        description: z.string().min(1).max(4000),
        court: z.string().max(200).optional(),
        outcome: z.string().max(2000).optional(),
        nextStep: z.string().max(2000).optional(),
      }),
      request.body
    );
    const event = await withTenant(ctx.tenantId, async (tx) => {
      const matter = await getMatterOrThrow(tx, ctx, request.params.id, "EDIT");
      const created = await tx.litigationEvent.create({
        data: {
          tenantId: ctx.tenantId,
          matterId: matter.id,
          eventDate: body.eventDate,
          eventType: body.eventType,
          description: body.description,
          court: body.court ?? null,
          outcome: body.outcome ?? null,
          nextStep: body.nextStep ?? null,
          createdBy: ctx.userId,
        },
      });
      await audit(tx, request, "LITIGATION_EVENT_ADDED", "LitigationEvent", created.id, {
        matterId: matter.id,
        eventType: body.eventType,
      });
      return created;
    });
    return reply.code(201).send({ event });
  });

  app.patch<{ Params: { id: string } }>("/api/litigation/:id", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "matter:write");
    const body = parse(
      z.object({
        eventDate: z.coerce.date().optional(),
        eventType: z.string().min(1).max(80).optional(),
        description: z.string().min(1).max(4000).optional(),
        court: z.string().max(200).nullable().optional(),
        outcome: z.string().max(2000).nullable().optional(),
        nextStep: z.string().max(2000).nullable().optional(),
      }),
      request.body
    );
    const event = await withTenant(ctx.tenantId, async (tx) => {
      const existing = await tx.litigationEvent.findFirst({ where: { id: request.params.id } });
      if (!existing) throw notFound("Litigation event not found");
      await getMatterOrThrow(tx, ctx, existing.matterId, "EDIT");
      const updated = await tx.litigationEvent.update({ where: { id: existing.id }, data: body });
      await audit(tx, request, "LITIGATION_EVENT_UPDATED", "LitigationEvent", updated.id, body);
      return updated;
    });
    return { event };
  });

  app.get<{ Params: { id: string } }>("/api/matters/:id/closure-items", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "matter:read");
    return withTenant(ctx.tenantId, async (tx) => {
      await getMatterOrThrow(tx, ctx, request.params.id, "VIEW");
      const items = await tx.matterClosureItem.findMany({
        where: { matterId: request.params.id },
        orderBy: { createdAt: "asc" },
      });
      return { items };
    });
  });

  app.post<{ Params: { id: string } }>("/api/matters/:id/closure-items", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "matter:write");
    const body = parse(
      z.object({ label: z.string().min(1).max(240), required: z.boolean().optional() }),
      request.body
    );
    const item = await withTenant(ctx.tenantId, async (tx) => {
      const matter = await getMatterOrThrow(tx, ctx, request.params.id, "EDIT");
      const created = await tx.matterClosureItem.create({
        data: {
          tenantId: ctx.tenantId,
          matterId: matter.id,
          label: body.label,
          required: body.required ?? true,
          createdBy: ctx.userId,
        },
      });
      await audit(tx, request, "CLOSURE_ITEM_ADDED", "MatterClosureItem", created.id, {
        matterId: matter.id,
        label: body.label,
      });
      return created;
    });
    return reply.code(201).send({ item });
  });

  app.patch<{ Params: { id: string } }>("/api/closure-items/:id", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "matter:write");
    const body = parse(
      z.object({
        label: z.string().min(1).max(240).optional(),
        required: z.boolean().optional(),
        completed: z.boolean().optional(),
      }),
      request.body
    );
    const item = await withTenant(ctx.tenantId, async (tx) => {
      const existing = await tx.matterClosureItem.findFirst({ where: { id: request.params.id } });
      if (!existing) throw notFound("Closure item not found");
      await getMatterOrThrow(tx, ctx, existing.matterId, "EDIT");
      const updated = await tx.matterClosureItem.update({
        where: { id: existing.id },
        data: {
          label: body.label,
          required: body.required,
          completedAt:
            body.completed === undefined ? undefined : body.completed ? new Date() : null,
          completedBy: body.completed === undefined ? undefined : body.completed ? ctx.userId : null,
        },
      });
      await audit(tx, request, "CLOSURE_ITEM_UPDATED", "MatterClosureItem", updated.id, body);
      return updated;
    });
    return { item };
  });
}

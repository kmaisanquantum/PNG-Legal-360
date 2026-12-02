import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma, withTenant } from "../lib/tenant-db";
import { hashPassword, requireAuth } from "../lib/auth";
import { assertPermission } from "../lib/permissions";
import { assertWithinLimit, visibleMatterIds } from "../lib/access";
import { badRequest, conflict, forbidden, notFound } from "../lib/errors";
import { parse, passwordSchema, zEmail, zUuid } from "../lib/validation";
import { audit, csv, serializeAudit, toJson } from "./helpers";
import { writeAudit } from "../lib/audit";

const ROLES = ["ADMIN", "PARTNER", "LAWYER", "PARALEGAL", "FINANCE", "CLIENT"] as const;

const settingsSchema = z.object({
  gstRateBps: z.number().int().min(0).max(10_000).optional(),
  matterReferenceFormat: z.string().min(1).max(80).optional(),
  invoiceNumberFormat: z.string().min(1).max(80).optional(),
  paymentTermsDays: z.number().int().min(0).max(365).optional(),
  trustRules: z.record(z.string(), z.unknown()).optional(),
  features: z
    .object({ ai: z.boolean().optional(), portal: z.boolean().optional(), offline: z.boolean().optional() })
    .partial()
    .optional(),
  branches: z
    .array(z.object({ name: z.string().min(1).max(120), address: z.string().max(300).optional() }))
    .max(50)
    .optional(),
  courtRules: z.record(z.string(), z.unknown()).optional(),
  timezone: z.string().max(80).optional(),
  firmAddress: z.string().max(300).optional(),
  firmPhone: z.string().max(40).optional(),
});

export async function registerTenantRoutes(app: FastifyInstance) {
  app.get("/api/config/settings", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "settings:manage");
    return { settings: ctx.tenant.settings ?? {}, tenant: { name: ctx.tenant.name, slug: ctx.tenant.slug, timezone: ctx.tenant.timezone } };
  });

  app.patch("/api/config/settings", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "settings:manage");
    const patch = parse(settingsSchema, request.body);
    const current = (ctx.tenant.settings ?? {}) as Record<string, unknown>;
    const merged = {
      ...current,
      ...patch,
      features: { ...((current.features as object) ?? {}), ...(patch.features ?? {}) },
    };
    const tenant = await prisma.tenant.update({
      where: { id: ctx.tenantId },
      data: {
        settings: toJson(merged),
        timezone: patch.timezone ?? ctx.tenant.timezone,
        address: patch.firmAddress ?? ctx.tenant.address,
        phone: patch.firmPhone ?? ctx.tenant.phone,
      },
    });
    await withTenant(ctx.tenantId, (tx) => audit(tx, request, "SETTINGS_UPDATED", "Tenant", ctx.tenantId, patch));
    return { settings: tenant.settings };
  });

  app.get("/api/users", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "user:manage");
    const members = await withTenant(ctx.tenantId, (tx) =>
      tx.membership.findMany({ orderBy: { createdAt: "asc" } })
    );
    const users = await prisma.user.findMany({
      where: { id: { in: members.map((m) => m.userId) } },
      select: { id: true, email: true, name: true, status: true, mfaEnabled: true, lastLoginAt: true },
    });
    const byId = new Map(users.map((u) => [u.id, u]));
    return {
      users: members
        .filter((m) => byId.has(m.userId))
        .map((m) => ({ ...byId.get(m.userId)!, membershipId: m.id, role: m.role, active: m.active })),
    };
  });

  app.post("/api/users", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "user:manage");
    const body = parse(
      z.object({
        email: zEmail,
        name: z.string().trim().min(1).max(160),
        password: passwordSchema,
        role: z.enum(ROLES),
        lawyer: z
          .object({
            title: z.string().max(80).optional(),
            barNumber: z.string().max(80).optional(),
            hourlyRateToea: z.number().int().min(0).max(2_147_483_647).optional(),
            activityType: z.string().max(60).optional(),
          })
          .optional(),
      }),
      request.body
    );

    await withTenant(ctx.tenantId, (tx) => assertWithinLimit(tx, ctx.tenantId, "USERS"));
    const existing = await prisma.user.findUnique({ where: { email: body.email } });
    if (existing) throw conflict("A user with that email already exists");

    const user = await prisma.user.create({
      data: {
        email: body.email,
        name: body.name,
        passwordHash: await hashPassword(body.password),
        mustChangePass: true,
      },
    });

    try {
      const membership = await withTenant(ctx.tenantId, async (tx) => {
        const m = await tx.membership.create({
          data: { tenantId: ctx.tenantId, userId: user.id, role: body.role },
        });
        if (body.role === "LAWYER" || body.role === "PARALEGAL") {
          const profile = await tx.lawyerProfile.create({
            data: {
              tenantId: ctx.tenantId,
              userId: user.id,
              title: body.lawyer?.title ?? null,
              barNumber: body.lawyer?.barNumber ?? null,
            },
          });
          if (body.lawyer?.hourlyRateToea !== undefined) {
            await tx.rateCard.create({
              data: {
                tenantId: ctx.tenantId,
                lawyerId: profile.id,
                activityType: body.lawyer.activityType ?? "GENERAL",
                hourlyRateToea: body.lawyer.hourlyRateToea,
                effectiveFrom: new Date(),
              },
            });
          }
        }
        await audit(tx, request, "USER_CREATED", "User", user.id, {
          email: body.email,
          role: body.role,
        });
        return m;
      });
      return reply.code(201).send({
        user: { id: user.id, email: user.email, name: user.name },
        membership: { id: membership.id, role: membership.role },
      });
    } catch (error) {
      await prisma.user.delete({ where: { id: user.id } }).catch(() => undefined);
      throw error;
    }
  });

  app.patch<{ Params: { id: string } }>("/api/users/:id", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "user:manage");
    const body = parse(
      z.object({ role: z.enum(ROLES).optional(), active: z.boolean().optional() }),
      request.body
    );
    const membership = await withTenant(ctx.tenantId, (tx) =>
      tx.membership.findFirst({ where: { userId: request.params.id } })
    );
    if (!membership) throw notFound("Member not found");
    if (membership.role === "ADMIN" && (body.role !== undefined || body.active === false)) {
      const admins = await withTenant(ctx.tenantId, (tx) =>
        tx.membership.count({ where: { role: "ADMIN", active: true } })
      );
      if (admins <= 1) throw badRequest("Cannot remove the last active administrator");
    }
    const updated = await withTenant(ctx.tenantId, async (tx) => {
      const m = await tx.membership.update({
        where: { id: membership.id },
        data: { role: body.role, active: body.active },
      });
      await audit(tx, request, "USER_UPDATED", "Membership", m.id, body);
      return m;
    });
    return { membership: updated };
  });

  app.delete<{ Params: { id: string } }>("/api/users/:id", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "user:manage");
    if (ctx.userId === request.params.id) throw badRequest("You cannot deactivate your own account");
    const membership = await withTenant(ctx.tenantId, (tx) =>
      tx.membership.findFirst({ where: { userId: request.params.id } })
    );
    if (!membership) throw notFound("Member not found");
    if (membership.role === "ADMIN") {
      const admins = await withTenant(ctx.tenantId, (tx) =>
        tx.membership.count({ where: { role: "ADMIN", active: true } })
      );
      if (admins <= 1) throw badRequest("Cannot remove the last active administrator");
    }
    await withTenant(ctx.tenantId, async (tx) => {
      await tx.membership.update({ where: { id: membership.id }, data: { active: false } });
      await audit(tx, request, "USER_DEACTIVATED", "Membership", membership.id, {});
    });
    return { ok: true };
  });

  app.get("/api/config/case-types", async (request) => {
    const ctx = requireAuth(request);
    const rows = await withTenant(ctx.tenantId, (tx) =>
      tx.caseType.findMany({ where: { active: true }, orderBy: { name: "asc" } })
    );
    return { caseTypes: rows };
  });

  app.post("/api/config/case-types", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "settings:manage");
    const body = parse(z.object({ name: z.string().min(1).max(120), code: z.string().min(1).max(40) }), request.body);
    const row = await withTenant(ctx.tenantId, async (tx) => {
      const created = await tx.caseType.create({ data: { tenantId: ctx.tenantId, ...body } });
      await audit(tx, request, "CASE_TYPE_CREATED", "CaseType", created.id, body);
      return created;
    });
    return reply.code(201).send({ caseType: row });
  });

  app.get("/api/config/courts", async (request) => {
    const ctx = requireAuth(request);
    const rows = await withTenant(ctx.tenantId, (tx) =>
      tx.court.findMany({ where: { active: true }, orderBy: { name: "asc" } })
    );
    return { courts: rows };
  });

  app.post("/api/config/courts", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "settings:manage");
    const body = parse(
      z.object({
        name: z.string().min(1).max(160),
        jurisdiction: z.string().min(1).max(160),
        address: z.string().max(300).optional(),
      }),
      request.body
    );
    const row = await withTenant(ctx.tenantId, async (tx) => {
      const created = await tx.court.create({ data: { tenantId: ctx.tenantId, ...body } });
      await audit(tx, request, "COURT_CREATED", "Court", created.id, body);
      return created;
    });
    return reply.code(201).send({ court: row });
  });

  app.get("/api/search", async (request) => {
    const ctx = requireAuth(request);
    const q = String((request.query as Record<string, unknown>).q ?? "").trim();
    if (q.length < 2) return { clients: [], matters: [], documents: [], diary: [] };
    const ids = await withTenant(ctx.tenantId, (tx) => visibleMatterIds(tx, ctx));

    const result = await withTenant(ctx.tenantId, async (tx) => {
      const [clients, matters, documents, diary] = await Promise.all([
        ctx.permissions.has("client:read")
          ? tx.client.findMany({
              where: { OR: [{ name: { contains: q, mode: "insensitive" } }, { email: { contains: q, mode: "insensitive" } }] },
              take: 10,
              select: { id: true, name: true, type: true },
            })
          : [],
        tx.matter.findMany({
          where: {
            AND: [
              ids === null ? {} : { id: { in: ids } },
              { OR: [{ title: { contains: q, mode: "insensitive" } }, { reference: { contains: q, mode: "insensitive" } }] },
            ],
          },
          take: 10,
          select: { id: true, reference: true, title: true, status: true },
        }),
        tx.document.findMany({
          where: {
            AND: [
              ids === null ? {} : { OR: [{ matterId: { in: ids } }, { matterId: null }] },
              { OR: [{ name: { contains: q, mode: "insensitive" } }, { contentText: { contains: q, mode: "insensitive" } }] },
            ],
          },
          take: 10,
          select: { id: true, name: true, matterId: true },
        }),
        tx.courtDiaryEntry.findMany({
          where: { title: { contains: q, mode: "insensitive" } },
          take: 10,
          select: { id: true, title: true, scheduledAt: true, type: true },
        }),
      ]);
      return { clients, matters, documents, diary };
    });
    return result;
  });

  app.get("/api/audit", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "audit:read");
    const limit = Math.min(Number((request.query as Record<string, unknown>).limit ?? 100), 500);
    const rows = await withTenant(ctx.tenantId, (tx) =>
      tx.auditLog.findMany({ orderBy: { createdAt: "desc" }, take: limit })
    );
    return { entries: rows.map(serializeAudit) };
  });

  app.get("/api/tenant/export", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "export:tenant");
    const exportData = await withTenant(ctx.tenantId, async (tx) => {
      const [
        clients, contacts, kyc, matters, tasks, diary, files, timeEntries, disbursements,
        invoices, invoiceLines, payments, retainers, trustAccounts, trustEntries,
        documents, documentVersions, workflows, appointments, enquiries, auditLogs,
      ] = await Promise.all([
        tx.client.findMany(), tx.contact.findMany(), tx.kycRecord.findMany(), tx.matter.findMany(),
        tx.matterTask.findMany(), tx.courtDiaryEntry.findMany(), tx.caseFile.findMany(),
        tx.timeEntry.findMany(), tx.disbursement.findMany(), tx.invoice.findMany(),
        tx.invoiceLine.findMany(), tx.payment.findMany(), tx.retainer.findMany(),
        tx.trustAccount.findMany(), tx.trustLedgerEntry.findMany(), tx.document.findMany(),
        tx.documentVersion.findMany(), tx.workflowInstance.findMany(), tx.appointmentRequest.findMany(),
        tx.enquiry.findMany(), tx.auditLog.findMany({ take: 10_000, orderBy: { createdAt: "desc" } }),
      ]);
      return {
        tenant: { id: ctx.tenantId, name: ctx.tenant.name, slug: ctx.tenant.slug },
        exportedAt: new Date().toISOString(),
        clients, contacts, kyc, matters, tasks, diary, files, timeEntries, disbursements,
        invoices, invoiceLines, payments, retainers, trustAccounts, trustEntries,
        documents, documentVersions, workflows, appointments, enquiries,
        auditLogs: auditLogs.map(serializeAudit),
      };
    });
    await withTenant(ctx.tenantId, (tx) => audit(tx, request, "TENANT_EXPORTED", "Tenant", ctx.tenantId, {}));
    if ((request.query as Record<string, unknown>).format === "csv") {
      reply.header("content-type", "text/csv; charset=utf-8");
      reply.header("content-disposition", "attachment; filename=tenant-export.csv");
      return csv(exportData.matters as unknown as Record<string, unknown>[]);
    }
    reply.header("content-disposition", `attachment; filename="tenant-${ctx.tenant.slug}-export.json"`);
    return exportData;
  });
}

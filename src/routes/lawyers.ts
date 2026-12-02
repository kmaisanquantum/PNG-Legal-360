import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma, withTenant, type TenantTx } from "../lib/tenant-db";
import { requireAuth } from "../lib/auth";
import { assertPermission } from "../lib/permissions";
import { notFound } from "../lib/errors";
import { parse, zUuid } from "../lib/validation";
import { audit } from "./helpers";

/** Effective-dated hourly rate lookup. Returns the newest card covering `date`. */
export async function lookupRate(
  tx: TenantTx,
  userId: string,
  date: Date,
  activityType = "GENERAL"
): Promise<number | null> {
  const profile = await tx.lawyerProfile.findFirst({ where: { userId } });
  if (!profile) return null;
  const exact = await tx.rateCard.findFirst({
    where: {
      lawyerId: profile.id,
      activityType,
      effectiveFrom: { lte: date },
      OR: [{ effectiveTo: null }, { effectiveTo: { gte: date } }],
    },
    orderBy: { effectiveFrom: "desc" },
  });
  if (exact) return exact.hourlyRateToea;
  const fallback = await tx.rateCard.findFirst({
    where: {
      lawyerId: profile.id,
      activityType: "GENERAL",
      effectiveFrom: { lte: date },
      OR: [{ effectiveTo: null }, { effectiveTo: { gte: date } }],
    },
    orderBy: { effectiveFrom: "desc" },
  });
  return fallback?.hourlyRateToea ?? null;
}

export async function registerLawyerRoutes(app: FastifyInstance) {
  app.get("/api/lawyers", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "lawyer:read");
    const profiles = await withTenant(ctx.tenantId, (tx) =>
      tx.lawyerProfile.findMany({ where: { active: true }, include: { rateCards: { orderBy: { effectiveFrom: "desc" } } }, orderBy: { createdAt: "asc" } })
    );
    const users = await prisma.user.findMany({
      where: { id: { in: profiles.map((p) => p.userId) } },
      select: { id: true, name: true, email: true },
    });
    const byId = new Map(users.map((u) => [u.id, u]));
    return {
      lawyers: profiles.map((p) => ({
        ...p,
        user: byId.get(p.userId) ?? null,
        currentRateToea: p.rateCards.find((r) => !r.effectiveTo)?.hourlyRateToea ?? null,
      })),
    };
  });

  app.post("/api/lawyers", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "lawyer:write");
    const body = parse(
      z.object({
        userId: zUuid,
        title: z.string().max(80).optional(),
        barNumber: z.string().max(80).optional(),
        admissionDate: z.coerce.date().optional(),
        specialisations: z.array(z.string().max(80)).max(20).optional(),
        bio: z.string().max(4000).optional(),
        hourlyRateToea: z.number().int().min(0).max(2_147_483_647).optional(),
        activityType: z.string().max(60).optional(),
      }),
      request.body
    );
    const profile = await withTenant(ctx.tenantId, async (tx) => {
      const membership = await tx.membership.findFirst({ where: { userId: body.userId, active: true } });
      if (!membership) throw notFound("User is not a member of this firm");
      const created = await tx.lawyerProfile.create({
        data: {
          tenantId: ctx.tenantId,
          userId: body.userId,
          title: body.title ?? null,
          barNumber: body.barNumber ?? null,
          admissionDate: body.admissionDate ?? null,
          specialisations: body.specialisations ?? [],
          bio: body.bio ?? null,
        },
      });
      if (body.hourlyRateToea !== undefined) {
        await tx.rateCard.create({
          data: {
            tenantId: ctx.tenantId,
            lawyerId: created.id,
            activityType: body.activityType ?? "GENERAL",
            hourlyRateToea: body.hourlyRateToea,
            effectiveFrom: new Date(),
          },
        });
      }
      await audit(tx, request, "LAWYER_PROFILE_CREATED", "LawyerProfile", created.id, { userId: body.userId });
      return created;
    });
    return reply.code(201).send({ lawyer: profile });
  });

  app.patch<{ Params: { id: string } }>("/api/lawyers/:id", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "lawyer:write");
    const body = parse(
      z.object({
        title: z.string().max(80).optional(),
        barNumber: z.string().max(80).optional(),
        admissionDate: z.coerce.date().optional(),
        specialisations: z.array(z.string().max(80)).max(20).optional(),
        bio: z.string().max(4000).optional(),
        active: z.boolean().optional(),
      }),
      request.body
    );
    const profile = await withTenant(ctx.tenantId, async (tx) => {
      const existing = await tx.lawyerProfile.findFirst({ where: { id: request.params.id } });
      if (!existing) throw notFound("Lawyer not found");
      const updated = await tx.lawyerProfile.update({ where: { id: existing.id }, data: body });
      await audit(tx, request, "LAWYER_PROFILE_UPDATED", "LawyerProfile", updated.id, body);
      return updated;
    });
    return { lawyer: profile };
  });

  app.get<{ Params: { id: string } }>("/api/lawyers/:id/rates", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "lawyer:read");
    const rates = await withTenant(ctx.tenantId, (tx) =>
      tx.rateCard.findMany({ where: { lawyerId: request.params.id }, orderBy: { effectiveFrom: "desc" } })
    );
    return { rates };
  });

  app.post<{ Params: { id: string } }>("/api/lawyers/:id/rates", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "lawyer:write");
    const body = parse(
      z.object({
        hourlyRateToea: z.number().int().min(0).max(2_147_483_647),
        effectiveFrom: z.coerce.date(),
        activityType: z.string().max(60).optional(),
      }),
      request.body
    );
    const rate = await withTenant(ctx.tenantId, async (tx) => {
      const profile = await tx.lawyerProfile.findFirst({ where: { id: request.params.id } });
      if (!profile) throw notFound("Lawyer not found");
      const activityType = body.activityType ?? "GENERAL";
      const previous = await tx.rateCard.findFirst({
        where: { lawyerId: profile.id, activityType, effectiveTo: null, effectiveFrom: { lt: body.effectiveFrom } },
        orderBy: { effectiveFrom: "desc" },
      });
      if (previous) {
        await tx.rateCard.update({
          where: { id: previous.id },
          data: { effectiveTo: new Date(body.effectiveFrom.getTime() - 1) },
        });
      }
      const created = await tx.rateCard.create({
        data: {
          tenantId: ctx.tenantId,
          lawyerId: profile.id,
          activityType,
          hourlyRateToea: body.hourlyRateToea,
          effectiveFrom: body.effectiveFrom,
        },
      });
      await audit(tx, request, "RATE_CARD_ADDED", "RateCard", created.id, {
        lawyerId: profile.id,
        hourlyRateToea: body.hourlyRateToea,
        effectiveFrom: body.effectiveFrom.toISOString(),
      });
      return created;
    });
    return reply.code(201).send({ rate });
  });

  app.get<{ Params: { id: string } }>("/api/lawyers/:id/rate", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "lawyer:read");
    const query = request.query as Record<string, unknown>;
    const date = query.date ? new Date(String(query.date)) : new Date();
    const profile = await withTenant(ctx.tenantId, (tx) =>
      tx.lawyerProfile.findFirst({ where: { id: request.params.id } })
    );
    if (!profile) throw notFound("Lawyer not found");
    const rate = await withTenant(ctx.tenantId, (tx) =>
      lookupRate(tx, profile.userId, date, String(query.activityType ?? "GENERAL"))
    );
    return { date, rateToea: rate };
  });
}

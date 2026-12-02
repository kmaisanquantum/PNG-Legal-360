import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma, withTenant } from "../lib/tenant-db";
import { createSession, hashPassword, requireAuth, setSessionCookie } from "../lib/auth";
import { assertPermission } from "../lib/permissions";
import { badRequest, conflict, forbidden, notFound, unauthorized } from "../lib/errors";
import { parse, passwordSchema, zEmail } from "../lib/validation";
import { config } from "../lib/config";
import { safeEqual } from "../lib/crypto";
import { gstFor } from "../lib/money";
import { formatNumber, gstRateBps, nextSequence } from "../lib/sequence";
import { audit } from "./helpers";
import { DEFAULT_PLANS, enforcePlanLimits, ensureDefaultPlans, usageFor } from "../services/subscription";

const CASE_TYPES = [
  ["Civil Litigation", "CIVIL"],
  ["Criminal Defence", "CRIMINAL"],
  ["Commercial and Corporate", "COMMERCIAL"],
  ["Land and Customary Title", "LAND"],
  ["Family Law", "FAMILY"],
  ["Employment Law", "EMPLOYMENT"],
  ["Constitutional and Human Rights", "CONSTITUTIONAL"],
];

const COURTS = [
  ["Supreme Court of Papua New Guinea", "National"],
  ["National Court of Justice — Waigani", "National Capital District"],
  ["National Court of Justice — Lae", "Morobe"],
  ["District Court — Port Moresby", "National Capital District"],
  ["District Court — Mount Hagen", "Western Highlands"],
];

function planEnum(code: string): "STARTER" | "PROFESSIONAL" | "ENTERPRISE" | "TRIAL" {
  if (code === "STARTER" || code === "PROFESSIONAL" || code === "ENTERPRISE") return code;
  return "TRIAL";
}

export async function registerSaasRoutes(app: FastifyInstance) {
  app.get("/api/plans", async () => {
    await ensureDefaultPlans();
    const plans = await prisma.subscriptionPlan.findMany({ where: { active: true }, orderBy: { priceToea: "asc" } });
    return { plans };
  });

  app.post(
    "/api/onboarding",
    { config: { rateLimit: { max: 5, timeWindow: "1 hour" } } },
    async (request, reply) => {
      if (config.onboardingToken) {
        const header = request.headers["x-onboarding-token"];
        if (typeof header !== "string" || !safeEqual(header, config.onboardingToken)) {
          throw unauthorized("A valid onboarding token is required");
        }
      }
      const body = parse(
        z.object({
          firmName: z.string().trim().min(2).max(200),
          slug: z.string().trim().min(2).max(60).regex(/^[a-z0-9-]+$/, "Use lowercase letters, numbers and hyphens"),
          adminName: z.string().trim().min(1).max(160),
          adminEmail: zEmail,
          password: passwordSchema,
          planCode: z.enum(["STARTER", "PROFESSIONAL", "ENTERPRISE"]).default("STARTER"),
          gstRateBps: z.number().int().min(0).max(10_000).optional(),
          address: z.string().max(300).optional(),
          phone: z.string().max(40).optional(),
          branches: z.array(z.object({ name: z.string().min(1).max(120), address: z.string().max(300).optional() })).max(20).optional(),
        }),
        request.body
      );

      await ensureDefaultPlans();
      const plan = await prisma.subscriptionPlan.findUnique({ where: { code: body.planCode } });
      if (!plan) throw badRequest("Unknown plan");
      if (await prisma.tenant.findUnique({ where: { slug: body.slug } })) throw conflict("That firm slug is taken");
      if (await prisma.user.findUnique({ where: { email: body.adminEmail } })) throw conflict("That email is already registered");

      const trialEndsAt = new Date(Date.now() + config.trialDays * 24 * 60 * 60 * 1000);
      const settings = {
        gstRateBps: body.gstRateBps ?? config.defaultGstRateBps,
        matterReferenceFormat: "MAT-{YYYY}-{SEQ:4}",
        invoiceNumberFormat: "INV-{YYYY}-{SEQ:5}",
        paymentTermsDays: 14,
        features: { ai: true, portal: true, offline: true },
        trustRules: { requireMakerChecker: true, noNegativeClientBalance: true },
        branches: body.branches ?? [{ name: "Head Office" }],
      };

      const tenant = await prisma.tenant.create({
        data: {
          name: body.firmName,
          slug: body.slug,
          plan: planEnum(plan.code),
          status: "ACTIVE",
          trialEndsAt,
          address: body.address ?? null,
          phone: body.phone ?? null,
          settings,
        },
      });
      let user;
      try {
        user = await prisma.user.create({
          data: {
            email: body.adminEmail,
            name: body.adminName,
            passwordHash: await hashPassword(body.password),
          },
        });
        await withTenant(tenant.id, async (tx) => {
          await tx.membership.create({ data: { tenantId: tenant.id, userId: user!.id, role: "ADMIN" } });
          await tx.subscription.create({
            data: {
              tenantId: tenant.id,
              planCode: plan.code,
              status: "TRIAL",
              trialEndsAt,
              currentPeriodStart: new Date(),
              currentPeriodEnd: trialEndsAt,
            },
          });
          await tx.caseType.createMany({
            data: CASE_TYPES.map(([name, code]) => ({ tenantId: tenant.id, name, code })),
          });
          await tx.court.createMany({
            data: COURTS.map(([name, jurisdiction]) => ({ tenantId: tenant.id, name, jurisdiction })),
          });
          await tx.trustAccount.create({
            data: { tenantId: tenant.id, name: "Client Trust Account", bankName: "BSP", openingBalanceToea: 0 },
          });
          await tx.auditLog.create({
            data: {
              tenantId: tenant.id,
              actorId: user!.id,
              action: "TENANT_ONBOARDED",
              entity: "Tenant",
              entityId: tenant.id,
              detail: { plan: plan.code, trialEndsAt: trialEndsAt.toISOString() },
            },
          });
        });
      } catch (error) {
        await prisma.user.delete({ where: { id: user?.id ?? "" } }).catch(() => undefined);
        await prisma.tenant.delete({ where: { id: tenant.id } }).catch(() => undefined);
        throw error;
      }

      const { token } = await createSession(user.id, tenant.id, {
        ip: request.ip,
        userAgent: String(request.headers["user-agent"] ?? ""),
      });
      setSessionCookie(reply, token);
      return reply.code(201).send({
        token,
        tenant: { id: tenant.id, name: tenant.name, slug: tenant.slug, trialEndsAt },
        user: { id: user.id, email: user.email, name: user.name },
        subscription: { planCode: plan.code, status: "TRIAL", trialEndsAt },
      });
    }
  );

  app.get("/api/subscription", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "subscription:manage");
    const subscription = await withTenant(ctx.tenantId, (tx) =>
      tx.subscription.findFirst({ where: { tenantId: ctx.tenantId }, include: { plan: true }, orderBy: { createdAt: "desc" } })
    );
    const usage = await withTenant(ctx.tenantId, (tx) => usageFor(tx, ctx.tenantId));
    return {
      subscription,
      usage,
      trialDaysLeft: subscription?.trialEndsAt
        ? Math.max(0, Math.ceil((subscription.trialEndsAt.getTime() - Date.now()) / (24 * 60 * 60 * 1000)))
        : null,
    };
  });

  app.post("/api/subscription/change", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "subscription:manage");
    const body = parse(
      z.object({ planCode: z.enum(["STARTER", "PROFESSIONAL", "ENTERPRISE"]), seats: z.number().int().min(1).max(500).optional() }),
      request.body
    );
    await ensureDefaultPlans();
    const plan = await prisma.subscriptionPlan.findUnique({ where: { code: body.planCode } });
    if (!plan) throw badRequest("Unknown plan");
    const subscription = await withTenant(ctx.tenantId, async (tx) => {
      const existing = await tx.subscription.findFirst({ where: { tenantId: ctx.tenantId }, orderBy: { createdAt: "desc" } });
      if (!existing) throw notFound("Subscription not found");
      await enforcePlanLimits(tx, ctx.tenantId, plan);
      const periodEnd = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
      const updated = await tx.subscription.update({
        where: { id: existing.id },
        data: {
          planCode: plan.code,
          status: "ACTIVE",
          seats: body.seats ?? existing.seats,
          currentPeriodStart: new Date(),
          currentPeriodEnd: periodEnd,
        },
        include: { plan: true },
      });
      await tx.tenant.update({ where: { id: ctx.tenantId }, data: { plan: planEnum(plan.code), trialEndsAt: null } });
      await audit(tx, request, "SUBSCRIPTION_CHANGED", "Subscription", updated.id, { planCode: plan.code });
      return updated;
    });
    return { subscription };
  });

  app.post("/api/subscription/cancel", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "subscription:manage");
    const subscription = await withTenant(ctx.tenantId, async (tx) => {
      const existing = await tx.subscription.findFirst({ where: { tenantId: ctx.tenantId }, orderBy: { createdAt: "desc" } });
      if (!existing) throw notFound("Subscription not found");
      const updated = await tx.subscription.update({
        where: { id: existing.id },
        data: { status: "CANCELLED", cancelledAt: new Date() },
      });
      await audit(tx, request, "SUBSCRIPTION_CANCELLED", "Subscription", updated.id, {});
      return updated;
    });
    return { subscription };
  });

  app.get("/api/subscription/usage", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "subscription:manage");
    return withTenant(ctx.tenantId, async (tx) => {
      const usage = await usageFor(tx, ctx.tenantId);
      const subscription = await tx.subscription.findFirst({
        where: { tenantId: ctx.tenantId },
        include: { plan: true },
        orderBy: { createdAt: "desc" },
      });
      const limits = (subscription?.plan.limits ?? {}) as Record<string, number>;
      return {
        usage,
        limits,
        percentages: {
          users: limits.users ? Math.round((usage.users / limits.users) * 100) : null,
          matters: limits.matters ? Math.round((usage.matters / limits.matters) * 100) : null,
          storageMb: limits.storageMb ? Math.round((usage.storageMb / limits.storageMb) * 100) : null,
          aiRequests: limits.aiRequests ? Math.round((usage.aiRequests / limits.aiRequests) * 100) : null,
        },
      };
    });
  });

  app.post("/api/subscription/usage/snapshot", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "subscription:manage");
    const records = await withTenant(ctx.tenantId, async (tx) => {
      const usage = await usageFor(tx, ctx.tenantId);
      const start = new Date();
      start.setUTCDate(1);
      start.setUTCHours(0, 0, 0, 0);
      const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
      const created = await Promise.all([
        tx.usageRecord.create({ data: { tenantId: ctx.tenantId, metric: "USERS", quantity: usage.users, periodStart: start, periodEnd: end } }),
        tx.usageRecord.create({ data: { tenantId: ctx.tenantId, metric: "MATTERS", quantity: usage.matters, periodStart: start, periodEnd: end } }),
        tx.usageRecord.create({ data: { tenantId: ctx.tenantId, metric: "STORAGE_MB", quantity: usage.storageMb, periodStart: start, periodEnd: end } }),
        tx.usageRecord.create({ data: { tenantId: ctx.tenantId, metric: "AI_REQUESTS", quantity: usage.aiRequests, periodStart: start, periodEnd: end } }),
      ]);
      await audit(tx, request, "USAGE_SNAPSHOT_RECORDED", "UsageRecord", null, usage);
      return created;
    });
    return { records };
  });

  app.get("/api/subscription/invoices", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "subscription:manage");
    const invoices = await withTenant(ctx.tenantId, (tx) =>
      tx.subscriptionInvoice.findMany({ orderBy: { createdAt: "desc" } })
    );
    return { invoices };
  });

  app.post("/api/subscription/invoices", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "subscription:manage");
    const invoice = await withTenant(ctx.tenantId, async (tx) => {
      const subscription = await tx.subscription.findFirst({
        where: { tenantId: ctx.tenantId },
        include: { plan: true },
        orderBy: { createdAt: "desc" },
      });
      if (!subscription) throw notFound("Subscription not found");
      const price = subscription.plan.priceToea;
      const rate = gstRateBps(ctx.tenant.settings);
      const gst = gstFor(price, rate, false);
      const seq = await nextSequence(tx, ctx.tenantId, "subscription_invoice");
      const number = formatNumber(`SUB-${ctx.tenant.slug}-{YYYY}-{SEQ:5}`, seq);
      const start = subscription.currentPeriodStart;
      const end = subscription.currentPeriodEnd ?? new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
      const created = await tx.subscriptionInvoice.create({
        data: {
          tenantId: ctx.tenantId,
          number,
          amountToea: price,
          gstToea: gst,
          totalToea: price + gst,
          status: "ISSUED",
          periodStart: start,
          periodEnd: end,
        },
      });
      await audit(tx, request, "SUBSCRIPTION_INVOICE_ISSUED", "SubscriptionInvoice", created.id, {
        number,
        totalToea: created.totalToea,
      });
      return created;
    });
    return reply.code(201).send({ invoice });
  });

  app.post<{ Params: { id: string } }>("/api/subscription/invoices/:id/pay", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "subscription:manage");
    const body = parse(z.object({ reference: z.string().min(1).max(120) }), request.body);
    const invoice = await withTenant(ctx.tenantId, async (tx) => {
      const existing = await tx.subscriptionInvoice.findFirst({ where: { id: request.params.id } });
      if (!existing) throw notFound("Invoice not found");
      if (existing.status === "PAID") throw badRequest("Invoice is already paid");
      const updated = await tx.subscriptionInvoice.update({
        where: { id: existing.id },
        data: { status: "PAID", paidAt: new Date() },
      });
      await audit(tx, request, "SUBSCRIPTION_INVOICE_PAID", "SubscriptionInvoice", updated.id, {
        reference: body.reference,
      });
      return updated;
    });
    return { invoice };
  });

  app.get("/api/support/tickets", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "support:create");
    const tickets = await withTenant(ctx.tenantId, (tx) =>
      tx.supportTicket.findMany({
        where: ctx.role === "ADMIN" ? {} : { createdBy: ctx.userId ?? undefined },
        orderBy: { createdAt: "desc" },
        take: 100,
      })
    );
    return { tickets };
  });

  app.post("/api/support/tickets", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "support:create");
    const body = parse(
      z.object({
        subject: z.string().min(1).max(200),
        body: z.string().min(1).max(5000),
        priority: z.enum(["LOW", "NORMAL", "HIGH", "URGENT"]).optional(),
      }),
      request.body
    );
    const ticket = await withTenant(ctx.tenantId, async (tx) => {
      const created = await tx.supportTicket.create({
        data: {
          tenantId: ctx.tenantId,
          subject: body.subject,
          body: body.body,
          priority: body.priority ?? "NORMAL",
          createdBy: ctx.userId,
        },
      });
      await audit(tx, request, "SUPPORT_TICKET_CREATED", "SupportTicket", created.id, { subject: body.subject });
      return created;
    });
    return reply.code(201).send({ ticket });
  });
}

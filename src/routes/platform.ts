import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { config } from "../lib/config";
import { prisma, withLookup, withTenant } from "../lib/tenant-db";
import {
  clearFailedLogins,
  createPlatformSession,
  createSession,
  hashPassword,
  isLocked,
  PLATFORM_SESSION_COOKIE,
  requireAuth,
  requirePlatform,
  verifyPassword,
} from "../lib/auth";
import { badRequest, forbidden, notFound, unauthorized } from "../lib/errors";
import { parse, zEmail, zUuid } from "../lib/validation";
import { decryptSecret, encryptSecret, randomToken, safeEqual, sha256 } from "../lib/crypto";
import { generateTotpSecret, otpauthUrl, verifyTotp } from "../lib/totp";
import { audit } from "./helpers";
import { ensureDefaultPlans } from "../services/subscription";

async function platformAdminUser() {
  let user = await prisma.user.findUnique({ where: { email: config.platformAdminEmail } });
  if (!user) {
    user = await prisma.user.create({
      data: {
        email: config.platformAdminEmail,
        name: "Deeps Systems Platform Admin",
        passwordHash: await hashPassword(config.platformAdminPassword || randomToken(32)),
        status: "ACTIVE",
      },
    });
  }
  return user;
}

async function platformAdminId(): Promise<string> {
  return (await platformAdminUser()).id;
}

function matchesSecret(value: string, secret: string | undefined): boolean {
  if (!secret) return false;
  return safeEqual(sha256(value), sha256(secret));
}

/**
 * The dedicated platform password is optional so existing deployments can use
 * the platform console without provisioning another secret. When it is unset,
 * the already-required platform token or the platform admin account password
 * is accepted instead.
 */
async function platformPasswordMatches(password: string): Promise<boolean> {
  if (config.platformAdminPassword) {
    return matchesSecret(password, config.platformAdminPassword);
  }
  const envToken = process.env.PLATFORM_ADMIN_TOKEN ?? process.env.ADMIN_TOKEN;
  if (
    (envToken && matchesSecret(password, envToken)) ||
    matchesSecret(password, config.platformToken)
  ) {
    return true;
  }
  const user = await prisma.user.findUnique({ where: { email: config.platformAdminEmail } });
  if (!user || user.status !== "ACTIVE") return false;
  return verifyPassword(user.passwordHash, password);
}

async function registerPlatformFailure(userId: string): Promise<void> {
  const user = await prisma.user.update({
    where: { id: userId },
    data: { failedAttempts: { increment: 1 } },
  });
  if (user.failedAttempts >= 20) {
    await prisma.user.update({
      where: { id: userId },
      data: { failedAttempts: 0, lockedUntil: new Date(Date.now() + 15 * 60 * 1000) },
    });
  }
}

async function impersonationTenant(id: string): Promise<string | null> {
  return withLookup("app.impersonation_id", id, async (tx) => {
    const session = await tx.impersonationSession.findFirst({
      where: { id },
      select: { tenantId: true },
    });
    return session?.tenantId ?? null;
  });
}

async function platformAudit(
  tenantId: string,
  actorId: string,
  action: string,
  entity: string,
  entityId: string | null,
  detail: Record<string, unknown>
) {
  await withTenant(tenantId, (tx) =>
    tx.auditLog.create({
      data: {
        tenantId,
        actorId,
        action,
        entity,
        entityId,
        detail: JSON.parse(JSON.stringify(detail)) as never,
      },
    })
  );
}

export async function registerPlatformRoutes(app: FastifyInstance) {
  app.post(
    "/api/platform/auth/login",
    { config: { rateLimit: { max: 10, timeWindow: "15 minutes" } } },
    async (request, reply) => {
      const body = parse(
        z.object({
          email: zEmail,
          password: z.string().min(1).max(200),
          totp: z.string().regex(/^\d{6}$/).optional(),
        }),
        request.body
      );
      const emailMatches = body.email.toLowerCase() === config.platformAdminEmail.toLowerCase();
      if (!emailMatches) throw unauthorized("Invalid email or password");

      const admin = await platformAdminUser();
      if (admin.status !== "ACTIVE") throw unauthorized("Platform account is disabled");
      if (isLocked(admin)) {
        return reply.code(423).send({
          error: "Platform account is temporarily locked after failed sign-in attempts.",
          code: "ACCOUNT_LOCKED",
        });
      }
      if (!(await platformPasswordMatches(body.password))) {
        await registerPlatformFailure(admin.id);
        throw unauthorized("Invalid email or password");
      }
      if (admin.mfaEnabled) {
        if (!body.totp) {
          return reply.code(401).send({ error: "MFA code required", code: "MFA_REQUIRED" });
        }
        if (!admin.mfaSecretEnc || !verifyTotp(decryptSecret(admin.mfaSecretEnc), body.totp)) {
          await registerPlatformFailure(admin.id);
          throw unauthorized("Invalid MFA code");
        }
      }
      await clearFailedLogins(admin.id);

      const token = createPlatformSession(admin.email);
      reply.setCookie(PLATFORM_SESSION_COOKIE, token, {
        httpOnly: true,
        secure: config.isProduction,
        sameSite: "strict",
        path: "/api/platform",
        maxAge: 8 * 60 * 60,
      });
      return {
        user: { email: admin.email, name: admin.name, mfaEnabled: admin.mfaEnabled },
        mfaSetupRequired: !admin.mfaEnabled,
      };
    }
  );

  app.get("/api/platform/auth/me", async (request) => {
    requirePlatform(request);
    return { user: { email: config.platformAdminEmail } };
  });

  app.post("/api/platform/auth/logout", async (_request, reply) => {
    reply.clearCookie(PLATFORM_SESSION_COOKIE, { path: "/api/platform" });
    return { ok: true };
  });

  app.post("/api/platform/auth/mfa/setup", async (request) => {
    requirePlatform(request);
    const admin = await platformAdminUser();
    if (admin.mfaEnabled) throw badRequest("MFA is already enabled; disable it before re-enrolling");
    const secret = generateTotpSecret();
    await prisma.user.update({
      where: { id: admin.id },
      data: { mfaSecretEnc: encryptSecret(secret) },
    });
    return { secret, otpauth: otpauthUrl(secret, admin.email, "Deeps Systems Platform") };
  });

  app.post("/api/platform/auth/mfa/enable", async (request) => {
    requirePlatform(request);
    const body = parse(z.object({ code: z.string().regex(/^\d{6}$/) }), request.body);
    const admin = await platformAdminUser();
    if (!admin.mfaSecretEnc) throw badRequest("Start MFA setup first");
    if (!verifyTotp(decryptSecret(admin.mfaSecretEnc), body.code)) throw badRequest("Invalid MFA code");
    await prisma.user.update({ where: { id: admin.id }, data: { mfaEnabled: true } });
    return { ok: true, mfaEnabled: true };
  });

  app.post("/api/platform/auth/mfa/disable", async (request) => {
    requirePlatform(request);
    const body = parse(
      z.object({ password: z.string().min(1).max(200), code: z.string().regex(/^\d{6}$/) }),
      request.body
    );
    const admin = await platformAdminUser();
    if (!(await platformPasswordMatches(body.password))) {
      throw badRequest("Password is incorrect");
    }
    if (!admin.mfaSecretEnc || !verifyTotp(decryptSecret(admin.mfaSecretEnc), body.code)) {
      throw badRequest("Invalid MFA code");
    }
    await prisma.user.update({
      where: { id: admin.id },
      data: { mfaEnabled: false, mfaSecretEnc: null },
    });
    return { ok: true, mfaEnabled: false };
  });

  app.get("/api/platform/tenants", async (request) => {
    requirePlatform(request);
    const tenants = await prisma.tenant.findMany({ orderBy: { createdAt: "desc" } });
    const enriched = await Promise.all(
      tenants.map(async (tenant) => {
        const subscription = await withTenant(tenant.id, (tx) =>
          tx.subscription.findFirst({ where: { tenantId: tenant.id }, include: { plan: true }, orderBy: { createdAt: "desc" } })
        );
        const counts = await withTenant(tenant.id, async (tx) => ({
          users: await tx.membership.count({ where: { active: true } }),
          clients: await tx.client.count(),
          matters: await tx.matter.count(),
        }));
        return { ...tenant, subscription, counts };
      })
    );
    return { tenants: enriched };
  });

  app.get<{ Params: { id: string } }>("/api/platform/tenants/:id/users", async (request) => {
    requirePlatform(request);
    const memberships = await withTenant(request.params.id, (tx) =>
      tx.membership.findMany({ where: { active: true }, orderBy: { createdAt: "asc" } })
    );
    const users = await prisma.user.findMany({
      where: { id: { in: memberships.map((m) => m.userId) } },
      select: { id: true, name: true, email: true },
    });
    const byId = new Map(users.map((u) => [u.id, u]));
    return {
      users: memberships.map((m) => ({
        userId: m.userId,
        role: m.role,
        name: byId.get(m.userId)?.name ?? "",
        email: byId.get(m.userId)?.email ?? "",
      })),
    };
  });

  app.post<{ Params: { id: string } }>("/api/platform/tenants/:id/suspend", async (request) => {
    requirePlatform(request);
    const admin = await platformAdminId();
    const tenant = await prisma.tenant.findUnique({ where: { id: request.params.id } });
    if (!tenant) throw notFound("Tenant not found");
    const updated = await prisma.tenant.update({ where: { id: tenant.id }, data: { status: "SUSPENDED" } });
    await withTenant(tenant.id, async (tx) => {
      const subscription = await tx.subscription.findFirst({ where: { tenantId: tenant.id }, orderBy: { createdAt: "desc" } });
      if (subscription) await tx.subscription.update({ where: { id: subscription.id }, data: { status: "SUSPENDED" } });
    });
    await platformAudit(tenant.id, admin, "TENANT_SUSPENDED", "Tenant", tenant.id, {});
    return { tenant: updated };
  });

  app.post<{ Params: { id: string } }>("/api/platform/tenants/:id/reactivate", async (request) => {
    requirePlatform(request);
    const admin = await platformAdminId();
    const tenant = await prisma.tenant.findUnique({ where: { id: request.params.id } });
    if (!tenant) throw notFound("Tenant not found");
    const updated = await prisma.tenant.update({ where: { id: tenant.id }, data: { status: "ACTIVE" } });
    await withTenant(tenant.id, async (tx) => {
      const subscription = await tx.subscription.findFirst({ where: { tenantId: tenant.id }, orderBy: { createdAt: "desc" } });
      if (subscription && subscription.status === "SUSPENDED") {
        await tx.subscription.update({ where: { id: subscription.id }, data: { status: "ACTIVE" } });
      }
    });
    await platformAudit(tenant.id, admin, "TENANT_REACTIVATED", "Tenant", tenant.id, {});
    return { tenant: updated };
  });

  app.get("/api/platform/usage", async (request) => {
    requirePlatform(request);
    const tenants = await prisma.tenant.findMany({ select: { id: true, name: true, slug: true, status: true } });
    const rows = await Promise.all(
      tenants.map(async (tenant) => {
        const usage = await withTenant(tenant.id, async (tx) => {
          const monthStart = new Date();
          monthStart.setUTCDate(1);
          monthStart.setUTCHours(0, 0, 0, 0);
          const [users, matters, files, documents, ai] = await Promise.all([
            tx.membership.count({ where: { active: true } }),
            tx.matter.count(),
            tx.caseFile.aggregate({ _sum: { sizeBytes: true } }),
            tx.document.aggregate({ _sum: { sizeBytes: true } }),
            tx.aiInteraction.count({ where: { createdAt: { gte: monthStart } } }),
          ]);
          return {
            users,
            matters,
            storageMb: Math.ceil(((files._sum.sizeBytes ?? 0) + (documents._sum.sizeBytes ?? 0)) / (1024 * 1024)),
            aiRequests: ai,
          };
        });
        return { ...tenant, usage };
      })
    );
    return { usage: rows };
  });

  app.get("/api/platform/analytics", async (request) => {
    requirePlatform(request);
    const tenants = await prisma.tenant.findMany();
    let mrrToea = 0;
    let activeSubscriptions = 0;
    let trialSubscriptions = 0;
    let users = 0;
    let matters = 0;
    for (const tenant of tenants) {
      const data = await withTenant(tenant.id, async (tx) => {
        const subscription = await tx.subscription.findFirst({
          where: { tenantId: tenant.id },
          include: { plan: true },
          orderBy: { createdAt: "desc" },
        });
        return {
          subscription,
          users: await tx.membership.count({ where: { active: true } }),
          matters: await tx.matter.count(),
        };
      });
      users += data.users;
      matters += data.matters;
      if (data.subscription?.status === "ACTIVE") {
        activeSubscriptions += 1;
        mrrToea += data.subscription.plan.priceToea;
      }
      if (data.subscription?.status === "TRIAL") trialSubscriptions += 1;
    }
    return {
      tenants: {
        total: tenants.length,
        active: tenants.filter((t) => t.status === "ACTIVE").length,
        suspended: tenants.filter((t) => t.status === "SUSPENDED").length,
      },
      subscriptions: { active: activeSubscriptions, trial: trialSubscriptions, mrrToea },
      usage: { users, matters },
    };
  });

  app.get("/api/platform/plans", async (request) => {
    requirePlatform(request);
    await ensureDefaultPlans();
    const plans = await prisma.subscriptionPlan.findMany({ orderBy: { priceToea: "asc" } });
    return { plans };
  });

  app.get("/api/platform/tickets", async (request) => {
    requirePlatform(request);
    const tenants = await prisma.tenant.findMany({ select: { id: true, name: true } });
    const tickets = [];
    for (const tenant of tenants) {
      const rows = await withTenant(tenant.id, (tx) =>
        tx.supportTicket.findMany({ orderBy: { createdAt: "desc" }, take: 100 })
      );
      for (const row of rows) tickets.push({ ...row, tenantName: tenant.name });
    }
    return { tickets: tickets.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()) };
  });

  app.patch<{ Params: { tenantId: string; id: string } }>(
    "/api/platform/tenants/:tenantId/tickets/:id",
    async (request) => {
      requirePlatform(request);
      const admin = await platformAdminId();
      const body = parse(
        z.object({
          status: z.enum(["OPEN", "IN_PROGRESS", "RESOLVED", "CLOSED"]).optional(),
          resolution: z.string().max(4000).optional(),
          assignedTo: zUuid.optional(),
        }),
        request.body
      );
      const ticket = await withTenant(request.params.tenantId, async (tx) => {
        const existing = await tx.supportTicket.findFirst({ where: { id: request.params.id } });
        if (!existing) throw notFound("Ticket not found");
        const updated = await tx.supportTicket.update({
          where: { id: existing.id },
          data: { status: body.status, resolution: body.resolution, assignedTo: body.assignedTo },
        });
        return updated;
      });
      await platformAudit(request.params.tenantId, admin, "SUPPORT_TICKET_UPDATED_BY_PLATFORM", "SupportTicket", ticket.id, body);
      return { ticket };
    }
  );

  app.get("/api/platform/impersonation", async (request) => {
    requirePlatform(request);
    const tenants = await prisma.tenant.findMany({ select: { id: true, name: true } });
    const sessions = [];
    for (const tenant of tenants) {
      const rows = await withTenant(tenant.id, (tx) =>
        tx.impersonationSession.findMany({ orderBy: { createdAt: "desc" }, take: 100 })
      );
      for (const row of rows) sessions.push({ ...row, tenantName: tenant.name });
    }
    return { sessions: sessions.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()) };
  });

  app.post("/api/platform/impersonation/request", async (request, reply) => {
    requirePlatform(request);
    const body = parse(
      z.object({
        tenantId: zUuid,
        targetUserId: zUuid,
        reason: z.string().min(5).max(1000),
        consentReference: z.string().max(200).optional(),
      }),
      request.body
    );
    const admin = await platformAdminId();
    const session = await withTenant(body.tenantId, async (tx) => {
      const membership = await tx.membership.findFirst({ where: { userId: body.targetUserId, active: true } });
      if (!membership) throw notFound("Target user is not a member of this firm");
      const created = await tx.impersonationSession.create({
        data: {
          tenantId: body.tenantId,
          adminUserId: admin,
          targetUserId: body.targetUserId,
          reason: body.reason,
          consentReference: body.consentReference ?? null,
          status: "REQUESTED",
        },
      });
      await tx.auditLog.create({
        data: {
          tenantId: body.tenantId,
          actorId: admin,
          action: "IMPERSONATION_REQUESTED",
          entity: "ImpersonationSession",
          entityId: created.id,
          detail: { targetUserId: body.targetUserId, reason: body.reason },
        },
      });
      return created;
    });
    return reply.code(201).send({ session });
  });

  app.post<{ Params: { id: string } }>("/api/platform/impersonation/:id/start", async (request) => {
    requirePlatform(request);
    const tenantId = await impersonationTenant(request.params.id);
    if (!tenantId) throw notFound("Impersonation session not found");
    const admin = await platformAdminId();
    const result = await withTenant(tenantId, async (tx) => {
      const session = await tx.impersonationSession.findFirst({ where: { id: request.params.id } });
      if (!session) throw notFound("Impersonation session not found");
      if (session.status !== "CONSENTED") {
        throw forbidden("The firm must consent before impersonation can start");
      }
      const created = await createSession(session.targetUserId, tenantId, {});
      const updated = await tx.impersonationSession.update({
        where: { id: session.id },
        data: { status: "ACTIVE", startedAt: new Date(), sessionId: created.sessionId },
      });
      await tx.auditLog.create({
        data: {
          tenantId,
          actorId: admin,
          action: "IMPERSONATION_STARTED",
          entity: "ImpersonationSession",
          entityId: updated.id,
          detail: { targetUserId: session.targetUserId, consentReference: session.consentReference },
        },
      });
      return { session: updated, token: created.token };
    });
    return result;
  });

  app.post<{ Params: { id: string } }>("/api/platform/impersonation/:id/end", async (request) => {
    requirePlatform(request);
    const tenantId = await impersonationTenant(request.params.id);
    if (!tenantId) throw notFound("Impersonation session not found");
    const admin = await platformAdminId();
    const session = await withTenant(tenantId, async (tx) => {
      const existing = await tx.impersonationSession.findFirst({ where: { id: request.params.id } });
      if (!existing) throw notFound("Impersonation session not found");
      if (existing.sessionId) {
        await tx.session.updateMany({
          where: { id: existing.sessionId, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      }
      const updated = await tx.impersonationSession.update({
        where: { id: existing.id },
        data: { status: "ENDED", endedAt: new Date() },
      });
      await tx.auditLog.create({
        data: {
          tenantId,
          actorId: admin,
          action: "IMPERSONATION_ENDED",
          entity: "ImpersonationSession",
          entityId: updated.id,
          detail: {},
        },
      });
      return updated;
    });
    return { session };
  });

  app.get<{ Params: { id: string } }>("/api/platform/tenants/:id/export", async (request) => {
    requirePlatform(request);
    const admin = await platformAdminId();
    const tenant = await prisma.tenant.findUnique({ where: { id: request.params.id } });
    if (!tenant) throw notFound("Tenant not found");
    const data = await withTenant(tenant.id, async (tx) => {
      const [clients, matters, invoices, payments, trustAccounts, trustEntries, documents, users] = await Promise.all([
        tx.client.findMany(),
        tx.matter.findMany(),
        tx.invoice.findMany(),
        tx.payment.findMany(),
        tx.trustAccount.findMany(),
        tx.trustLedgerEntry.findMany(),
        tx.document.findMany(),
        tx.membership.findMany(),
      ]);
      return {
        tenant: { id: tenant.id, name: tenant.name, slug: tenant.slug },
        exportedAt: new Date().toISOString(),
        clients,
        matters,
        invoices,
        payments,
        trustAccounts,
        trustEntries,
        documents,
        memberships: users,
      };
    });
    await platformAudit(tenant.id, admin, "TENANT_EXPORTED_BY_PLATFORM", "Tenant", tenant.id, {});
    return data;
  });

  // Tenant-side consent. The firm administrator explicitly authorises the session.
  app.post<{ Params: { id: string } }>("/api/impersonation/:id/consent", async (request) => {
    const ctx = requireAuth(request);
    if (ctx.role !== "ADMIN") throw forbidden("Only a firm administrator can consent to impersonation");
    const body = parse(z.object({ consentReference: z.string().min(3).max(200) }), request.body);
    const session = await withTenant(ctx.tenantId, async (tx) => {
      const existing = await tx.impersonationSession.findFirst({
        where: { id: request.params.id, tenantId: ctx.tenantId },
      });
      if (!existing) throw notFound("Impersonation session not found");
      if (existing.status !== "REQUESTED") throw badRequest("Session is not awaiting consent");
      const updated = await tx.impersonationSession.update({
        where: { id: existing.id },
        data: {
          status: "CONSENTED",
          consentGrantedBy: ctx.userId,
          consentGrantedAt: new Date(),
          consentReference: body.consentReference,
        },
      });
      await audit(tx, request, "IMPERSONATION_CONSENTED", "ImpersonationSession", updated.id, {
        consentReference: body.consentReference,
      });
      return updated;
    });
    return { session };
  });

  app.get("/api/impersonation", async (request) => {
    const ctx = requireAuth(request);
    if (ctx.role !== "ADMIN") throw forbidden("Only a firm administrator can view impersonation sessions");
    const sessions = await withTenant(ctx.tenantId, (tx) =>
      tx.impersonationSession.findMany({ orderBy: { createdAt: "desc" }, take: 100 })
    );
    return { sessions };
  });
}

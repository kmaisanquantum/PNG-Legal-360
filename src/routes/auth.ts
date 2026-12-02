import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma, withTenant } from "../lib/tenant-db";
import {
  clearFailedLogins,
  clearSessionCookie,
  createSession,
  hashPassword,
  isLocked,
  registerFailedLogin,
  requireAuth,
  resolveAuthToken,
  setSessionCookie,
  userMemberships,
  verifyPassword,
} from "../lib/auth";
import { decryptSecret, encryptSecret, randomToken, sha256 } from "../lib/crypto";
import { badRequest, forbidden, unauthorized } from "../lib/errors";
import { parse, passwordSchema, zEmail } from "../lib/validation";
import { generateTotpSecret, otpauthUrl, verifyTotp } from "../lib/totp";
import { sendEmail } from "../lib/mailer";
import { writeAudit } from "../lib/audit";

const emptyToUndefined = (value: unknown) => (value === "" ? undefined : value);
const loginSchema = z.object({
  email: zEmail,
  password: z.string().min(1).max(200),
  tenantSlug: z.preprocess(emptyToUndefined, z.string().trim().min(1).max(80).optional()),
  totp: z.preprocess(emptyToUndefined, z.string().trim().max(10).optional()),
});

const resetRequestSchema = z.object({ email: zEmail });
const resetSchema = z.object({ token: z.string().min(10).max(500), password: passwordSchema });
const mfaEnableSchema = z.object({ code: z.string().trim().min(6).max(10) });
const mfaDisableSchema = z.object({
  password: z.string().min(1).max(200),
  code: z.string().trim().min(6).max(10),
});
const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(200),
  newPassword: passwordSchema,
});

async function membershipsWithTenants(userId: string) {
  const rows = await userMemberships(userId);
  const tenants = await prisma.tenant.findMany({ where: { id: { in: rows.map((r) => r.tenantId) } } });
  const byId = new Map(tenants.map((t) => [t.id, t]));
  return rows
    .filter((r) => byId.has(r.tenantId))
    .map((r) => ({
      tenantId: r.tenantId,
      role: r.role,
      tenantName: byId.get(r.tenantId)!.name,
      slug: byId.get(r.tenantId)!.slug,
      status: byId.get(r.tenantId)!.status,
    }));
}

async function auditForUser(
  userId: string,
  actorId: string,
  action: string,
  detail: Record<string, unknown>
) {
  const memberships = await userMemberships(userId);
  for (const membership of memberships) {
    await withTenant(membership.tenantId, (tx) =>
      writeAudit(tx, {
        tenantId: membership.tenantId,
        actorId,
        action,
        entity: "User",
        entityId: userId,
        detail,
      })
    );
  }
}

export async function registerAuthRoutes(app: FastifyInstance) {
  app.post(
    "/api/auth/login",
    { config: { rateLimit: { max: process.env.NODE_ENV === "test" ? 1000 : 10, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const body = parse(loginSchema, request.body);
      const user = await prisma.user.findUnique({ where: { email: body.email } });
      if (!user || user.status !== "ACTIVE") {
        return reply.code(401).send({ error: "Invalid email or password" });
      }
      if (isLocked(user)) {
        return reply.code(423).send({ error: "Account temporarily locked. Try again later." });
      }
      const valid = await verifyPassword(user.passwordHash, body.password);
      if (!valid) {
        await registerFailedLogin(user.id);
        request.log.warn({ userId: user.id }, "failed login");
        return reply.code(401).send({ error: "Invalid email or password" });
      }
      if (user.mfaEnabled) {
        if (!body.totp) return reply.code(401).send({ error: "MFA code required", mfaRequired: true });
        if (!user.mfaSecretEnc) return reply.code(401).send({ error: "MFA is misconfigured" });
        let ok = false;
        try {
          ok = verifyTotp(decryptSecret(user.mfaSecretEnc), body.totp);
        } catch {
          ok = false;
        }
        if (!ok) {
          await registerFailedLogin(user.id);
          return reply.code(401).send({ error: "Invalid MFA code", mfaRequired: true });
        }
      }

      const memberships = await membershipsWithTenants(user.id);
      if (memberships.length === 0) throw forbidden("No firm membership for this account");

      let membership = memberships[0];
      if (body.tenantSlug) {
        const found = memberships.find((m) => m.slug === body.tenantSlug);
        if (!found) return reply.code(401).send({ error: "Invalid email or password" });
        membership = found;
      } else if (memberships.length > 1) {
        return reply.code(400).send({
          error: "Select a firm to sign in to",
          code: "TENANT_REQUIRED",
          tenants: memberships.map((m) => ({ slug: m.slug, name: m.tenantName })),
        });
      }

      const tenant = await prisma.tenant.findUnique({ where: { id: membership.tenantId } });
      if (!tenant) return reply.code(401).send({ error: "Invalid email or password" });
      if (tenant.status !== "ACTIVE") {
        return reply.code(403).send({ error: "Firm account is suspended. Contact Deeps Systems support." });
      }

      const { token } = await createSession(user.id, tenant.id, { ip: request.ip, userAgent: String(request.headers["user-agent"] ?? "") });
      await clearFailedLogins(user.id);
      setSessionCookie(reply, token);
      await withTenant(tenant.id, (tx) =>
        writeAudit(tx, {
          tenantId: tenant.id,
          actorId: user.id,
          action: "LOGIN",
          entity: "User",
          entityId: user.id,
          detail: { ip: request.ip },
          ip: request.ip,
        })
      );

      return {
        token,
        user: { id: user.id, email: user.email, name: user.name, mfaEnabled: user.mfaEnabled },
        tenant: { id: tenant.id, name: tenant.name, slug: tenant.slug },
        role: membership.role,
        memberships,
      };
    }
  );

  app.post("/api/auth/logout", async (request, reply) => {
    const ctx = requireAuth(request);
    if (ctx.sessionId) {
      await prisma.session.update({
        where: { id: ctx.sessionId },
        data: { revokedAt: new Date() },
      });
      await withTenant(ctx.tenantId, (tx) =>
        writeAudit(tx, {
          tenantId: ctx.tenantId,
          actorId: ctx.userId,
          action: "LOGOUT",
          entity: "Session",
          entityId: ctx.sessionId,
          detail: {},
          ip: request.ip,
        })
      );
    }
    clearSessionCookie(reply);
    return { ok: true };
  });

  app.get("/api/auth/me", async (request) => {
    const ctx = requireAuth(request);
    if (ctx.isApiKey) {
      return {
        apiKey: { id: ctx.apiKeyId, scopes: ctx.scopes },
        tenant: { id: ctx.tenant.id, name: ctx.tenant.name, slug: ctx.tenant.slug },
      };
    }
    const user = await prisma.user.findUnique({ where: { id: ctx.userId! } });
    if (!user) throw unauthorized();
    return {
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        mfaEnabled: user.mfaEnabled,
        mustChangePass: user.mustChangePass,
      },
      tenant: {
        id: ctx.tenant.id,
        name: ctx.tenant.name,
        slug: ctx.tenant.slug,
        settings: ctx.tenant.settings,
        plan: ctx.tenant.plan,
        status: ctx.tenant.status,
      },
      role: ctx.role,
      permissions: [...ctx.permissions],
      memberships: await membershipsWithTenants(user.id),
    };
  });

  app.post("/api/auth/switch-tenant", async (request) => {
    const ctx = requireAuth(request);
    const body = parse(z.object({ tenantId: z.string().uuid() }), request.body);
    if (!ctx.sessionId || !ctx.userId) throw forbidden("Session required");
    const memberships = await userMemberships(ctx.userId);
    const membership = memberships.find((m) => m.tenantId === body.tenantId);
    if (!membership) throw forbidden("Not a member of that firm");
    const tenant = await prisma.tenant.findUnique({ where: { id: body.tenantId } });
    if (!tenant || tenant.status !== "ACTIVE") throw forbidden("Firm is not active");
    await prisma.session.update({ where: { id: ctx.sessionId }, data: { tenantId: tenant.id } });
    await withTenant(tenant.id, (tx) =>
      writeAudit(tx, {
        tenantId: tenant.id,
        actorId: ctx.userId,
        action: "TENANT_SWITCHED",
        entity: "Session",
        entityId: ctx.sessionId,
        detail: { from: ctx.tenantId },
        ip: request.ip,
      })
    );
    return { tenant: { id: tenant.id, name: tenant.name, slug: tenant.slug }, role: membership.role };
  });

  app.post(
    "/api/auth/password/forgot",
    { config: { rateLimit: { max: 5, timeWindow: "15 minutes" } } },
    async (request) => {
      const body = parse(resetRequestSchema, request.body);
      const user = await prisma.user.findUnique({ where: { email: body.email } });
      if (!user || user.status !== "ACTIVE") return { ok: true };
      const token = randomToken(32);
      await prisma.passwordResetToken.create({
        data: { userId: user.id, tokenHash: sha256(token), expiresAt: new Date(Date.now() + 60 * 60 * 1000) },
      });
      const link = `${request.protocol}://${request.host}/#/reset?token=${token}`;
      await sendEmail({
        to: user.email,
        subject: "DeepsLegal360 password reset",
        text: `Use this link within one hour to reset your password: ${link}`,
      });
      request.log.info({ userId: user.id }, "password reset requested");
      return process.env.NODE_ENV === "production" ? { ok: true } : { ok: true, resetToken: token };
    }
  );

  app.post("/api/auth/password/reset", async (request) => {
    const body = parse(resetSchema, request.body);
    const tokenHash = sha256(body.token);
    const record = await prisma.passwordResetToken.findUnique({ where: { tokenHash } });
    if (!record || record.usedAt || record.expiresAt < new Date()) {
      throw badRequest("Reset link is invalid or expired");
    }
    const passwordHash = await hashPassword(body.password);
    await prisma.$transaction([
      prisma.user.update({ where: { id: record.userId }, data: { passwordHash, failedAttempts: 0, lockedUntil: null } }),
      prisma.passwordResetToken.update({ where: { id: record.id }, data: { usedAt: new Date() } }),
      prisma.session.updateMany({ where: { userId: record.userId, revokedAt: null }, data: { revokedAt: new Date() } }),
    ]);
    await auditForUser(record.userId, record.userId, "PASSWORD_RESET", {});
    return { ok: true };
  });

  app.post("/api/auth/change-password", async (request) => {
    const ctx = requireAuth(request);
    if (!ctx.userId) throw forbidden("Session required");
    const body = parse(changePasswordSchema, request.body);
    const user = await prisma.user.findUnique({ where: { id: ctx.userId } });
    if (!user || !(await verifyPassword(user.passwordHash, body.currentPassword))) {
      throw badRequest("Current password is incorrect");
    }
    await prisma.user.update({
      where: { id: user.id },
      data: { passwordHash: await hashPassword(body.newPassword), mustChangePass: false },
    });
    await prisma.session.updateMany({
      where: { userId: user.id, id: { not: ctx.sessionId ?? undefined }, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    await withTenant(ctx.tenantId, (tx) =>
      writeAudit(tx, {
        tenantId: ctx.tenantId,
        actorId: user.id,
        action: "PASSWORD_CHANGED",
        entity: "User",
        entityId: user.id,
        detail: {},
        ip: request.ip,
      })
    );
    return { ok: true };
  });

  app.post("/api/auth/mfa/setup", async (request) => {
    const ctx = requireAuth(request);
    if (!ctx.userId) throw forbidden("Session required");
    const user = await prisma.user.findUnique({ where: { id: ctx.userId } });
    if (!user) throw unauthorized();
    const secret = generateTotpSecret();
    await prisma.user.update({ where: { id: user.id }, data: { mfaSecretEnc: encryptSecret(secret) } });
    return { secret, otpauth: otpauthUrl(secret, user.email) };
  });

  app.post("/api/auth/mfa/enable", async (request) => {
    const ctx = requireAuth(request);
    if (!ctx.userId) throw forbidden("Session required");
    const body = parse(mfaEnableSchema, request.body);
    const user = await prisma.user.findUnique({ where: { id: ctx.userId } });
    if (!user?.mfaSecretEnc) throw badRequest("Start MFA setup first");
    if (!verifyTotp(decryptSecret(user.mfaSecretEnc), body.code)) throw badRequest("Invalid MFA code");
    await prisma.user.update({ where: { id: user.id }, data: { mfaEnabled: true } });
    await withTenant(ctx.tenantId, (tx) =>
      writeAudit(tx, {
        tenantId: ctx.tenantId,
        actorId: user.id,
        action: "MFA_ENABLED",
        entity: "User",
        entityId: user.id,
        detail: {},
        ip: request.ip,
      })
    );
    return { ok: true };
  });

  app.post("/api/auth/mfa/disable", async (request) => {
    const ctx = requireAuth(request);
    if (!ctx.userId) throw forbidden("Session required");
    const body = parse(mfaDisableSchema, request.body);
    const user = await prisma.user.findUnique({ where: { id: ctx.userId } });
    if (!user || !(await verifyPassword(user.passwordHash, body.password))) {
      throw badRequest("Password is incorrect");
    }
    if (!user.mfaSecretEnc || !verifyTotp(decryptSecret(user.mfaSecretEnc), body.code)) {
      throw badRequest("Invalid MFA code");
    }
    await prisma.user.update({
      where: { id: user.id },
      data: { mfaEnabled: false, mfaSecretEnc: null },
    });
    await withTenant(ctx.tenantId, (tx) =>
      writeAudit(tx, {
        tenantId: ctx.tenantId,
        actorId: user.id,
        action: "MFA_DISABLED",
        entity: "User",
        entityId: user.id,
        detail: {},
        ip: request.ip,
      })
    );
    return { ok: true };
  });

  // Revoke a single session by token (used by tests and admin tooling).
  app.get("/api/auth/sessions", async (request) => {
    const ctx = requireAuth(request);
    if (!ctx.userId) throw forbidden("Session required");
    const sessions = await prisma.session.findMany({
      where: { userId: ctx.userId, revokedAt: null, expiresAt: { gt: new Date() } },
      select: { id: true, ip: true, userAgent: true, createdAt: true, lastSeenAt: true, tenantId: true },
      orderBy: { createdAt: "desc" },
    });
    return { sessions };
  });

  app.delete<{ Params: { id: string } }>("/api/auth/sessions/:id", async (request) => {
    const ctx = requireAuth(request);
    if (!ctx.userId) throw forbidden("Session required");
    await prisma.session.updateMany({
      where: { id: request.params.id, userId: ctx.userId },
      data: { revokedAt: new Date() },
    });
    return { ok: true };
  });
}

import argon2 from "argon2";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Role, Tenant } from "@prisma/client";
import { config } from "./config";
import { prisma, withLookup, withTenant, withUser } from "./tenant-db";
import { randomToken, safeEqual, sha256, sign, verifySignature } from "./crypto";
import { permissionsFor, type Permission } from "./permissions";
import { forbidden, unauthorized } from "./errors";

export interface AuthContext {
  userId: string | null;
  tenantId: string;
  role: Role;
  tenant: Tenant;
  sessionId?: string;
  apiKeyId?: string;
  scopes?: string[];
  isApiKey: boolean;
  permissions: Set<Permission>;
}

export const MAX_FAILED_LOGINS = 5;
export const LOCK_MS = 15 * 60 * 1000;
export const PLATFORM_SESSION_COOKIE = "dl360_platform_session";
const PLATFORM_SESSION_TTL_MS = 8 * 60 * 60 * 1000;

export function createPlatformSession(email: string): string {
  const payload = Buffer.from(
    JSON.stringify({ email, expiresAt: Date.now() + PLATFORM_SESSION_TTL_MS })
  ).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

export function isPlatformSessionValid(token: string): boolean {
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra || !verifySignature(payload, signature)) return false;
  try {
    const session = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      email?: unknown;
      expiresAt?: unknown;
    };
    return (
      typeof session.email === "string" &&
      session.email.toLowerCase() === config.platformAdminEmail.toLowerCase() &&
      typeof session.expiresAt === "number" &&
      session.expiresAt > Date.now()
    );
  } catch {
    return false;
  }
}

export async function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, { type: argon2.argon2id, memoryCost: 19456, timeCost: 2 });
}

export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, password);
  } catch {
    return false;
  }
}

interface MembershipRow {
  tenantId: string;
  role: Role;
  active: boolean;
}

/** Membership is tenant-scoped; the self-read RLS policy resolves a user's own rows. */
export async function userMemberships(userId: string): Promise<MembershipRow[]> {
  return withUser(userId, (tx) =>
    tx.membership.findMany({
      where: { userId, active: true },
      select: { tenantId: true, role: true, active: true },
    })
  );
}

export async function createSession(
  userId: string,
  tenantId: string,
  meta: { ip?: string; userAgent?: string } = {}
): Promise<{ token: string; sessionId: string }> {
  const token = randomToken(32);
  const session = await prisma.session.create({
    data: {
      userId,
      tenantId,
      tokenHash: sha256(token),
      ip: meta.ip ?? null,
      userAgent: (meta.userAgent ?? "").slice(0, 300),
      expiresAt: new Date(Date.now() + config.sessionTtlHours * 60 * 60 * 1000),
    },
  });
  return { token, sessionId: session.id };
}

export async function resolveAuthToken(token: string): Promise<AuthContext | null> {
  if (!token) return null;
  const session = await prisma.session.findUnique({ where: { tokenHash: sha256(token) } });
  if (!session || session.revokedAt || session.expiresAt < new Date()) return null;
  const user = await prisma.user.findUnique({ where: { id: session.userId } });
  if (!user || user.status !== "ACTIVE") return null;
  if (!session.tenantId) return null;
  const tenant = await prisma.tenant.findUnique({ where: { id: session.tenantId } });
  if (!tenant) return null;
  const memberships = await userMemberships(user.id);
  const membership = memberships.find((m) => m.tenantId === session.tenantId && m.active);
  if (!membership) return null;

  // Best-effort activity tracking; never block a request on it.
  void prisma.session
    .update({ where: { id: session.id }, data: { lastSeenAt: new Date() } })
    .catch(() => undefined);

  return {
    userId: user.id,
    tenantId: tenant.id,
    role: membership.role,
    tenant,
    sessionId: session.id,
    isApiKey: false,
    permissions: permissionsFor(membership.role),
  };
}

export async function resolveApiKey(rawKey: string): Promise<AuthContext | null> {
  if (!rawKey.startsWith("dl360_")) return null;
  const hash = sha256(rawKey);
  const tenantId = await withLookup("app.api_key_hash", hash, async (tx) => {
    const key = await tx.apiKey.findFirst({
      where: {
        keyHash: hash,
        revokedAt: null,
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      },
      select: { tenantId: true },
    });
    return key?.tenantId ?? null;
  });
  if (!tenantId) return null;

  return withTenant(tenantId, async (tx) => {
    const key = await tx.apiKey.findFirst({
      where: { keyHash: hash, revokedAt: null },
    });
    if (!key) return null;
    if (key.expiresAt && key.expiresAt < new Date()) return null;
    await tx.apiKey.update({ where: { id: key.id }, data: { lastUsedAt: new Date() } });
    const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant) return null;
    return {
      userId: null,
      tenantId,
      role: "LAWYER" as Role,
      tenant,
      apiKeyId: key.id,
      scopes: key.scopes,
      isApiKey: true,
      permissions: new Set<Permission>(),
    } satisfies AuthContext;
  });
}

export function bearerToken(header: string | undefined): string | undefined {
  if (!header?.startsWith("Bearer ")) return undefined;
  return header.slice("Bearer ".length);
}

export function setSessionCookie(reply: FastifyReply, token: string): void {
  reply.setCookie(config.cookieName, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: config.isProduction,
    path: "/",
    maxAge: config.sessionTtlHours * 60 * 60,
  });
}

export function clearSessionCookie(reply: FastifyReply): void {
  reply.clearCookie(config.cookieName, { path: "/" });
}

export function requireAuth(request: FastifyRequest): AuthContext {
  if (!request.auth) throw unauthorized();
  return request.auth;
}

export function requirePlatform(request: FastifyRequest): void {
  const header = request.headers["x-platform-token"];
  if (typeof header === "string" && safeEqual(header, config.platformToken)) return;
  const session = request.cookies?.[PLATFORM_SESSION_COOKIE];
  if (session && isPlatformSessionValid(session)) return;
  throw unauthorized("Platform authentication required");
}

export async function registerFailedLogin(userId: string): Promise<void> {
  const user = await prisma.user.update({
    where: { id: userId },
    data: { failedAttempts: { increment: 1 } },
  });
  if (user.failedAttempts >= MAX_FAILED_LOGINS) {
    await prisma.user.update({
      where: { id: userId },
      data: { failedAttempts: 0, lockedUntil: new Date(Date.now() + LOCK_MS) },
    });
  }
}

export async function clearFailedLogins(userId: string): Promise<void> {
  await prisma.user.update({
    where: { id: userId },
    data: { failedAttempts: 0, lockedUntil: null, lastLoginAt: new Date() },
  });
}

export function isLocked(user: { lockedUntil: Date | null }): boolean {
  return Boolean(user.lockedUntil && user.lockedUntil > new Date());
}

export function assertTenantActive(auth: AuthContext): void {
  if (auth.tenant.status !== "ACTIVE") {
    throw forbidden("This firm account is suspended. Contact Deeps Systems support.");
  }
}

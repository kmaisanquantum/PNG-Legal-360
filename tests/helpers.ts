import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Role } from "@prisma/client";
import { prisma, withTenant } from "../src/lib/tenant-db";
import { createSession, hashPassword } from "../src/lib/auth";

export const PASSWORD = "TestPassword123";

export async function createFirm(
  role: Role = "PARTNER",
  opts: { settings?: Record<string, unknown>; plan?: { limits: Record<string, number>; status?: string; trialEndsAt?: Date } } = {}
) {
  const id = randomUUID();
  const tenant = await prisma.tenant.create({
    data: {
      id,
      name: `Test Firm ${id.slice(0, 8)}`,
      slug: `firm-${id}`,
      settings: (opts.settings ?? { gstRateBps: 1000 }) as object,
    },
  });
  const user = await prisma.user.create({
    data: {
      email: `user-${id}@test.pg`,
      name: `User ${role}`,
      passwordHash: await hashPassword(PASSWORD),
    },
  });
  await withTenant(tenant.id, (tx) =>
    tx.membership.create({ data: { tenantId: tenant.id, userId: user.id, role } })
  );
  if (opts.plan) {
    const plan = await prisma.subscriptionPlan.upsert({
      where: { code: `TEST-${id}` },
      create: {
        code: `TEST-${id}`,
        name: "Test plan",
        limits: opts.plan.limits as object,
      },
      update: {},
    });
    await withTenant(tenant.id, (tx) =>
      tx.subscription.create({
        data: {
          tenantId: tenant.id,
          planCode: plan.code,
          status: (opts.plan!.status ?? "ACTIVE") as never,
          trialEndsAt: opts.plan!.trialEndsAt ?? new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
        },
      })
    );
  }
  const { token } = await createSession(user.id, tenant.id, {});
  return { tenant, user, token, password: PASSWORD };
}

export async function addUser(tenantId: string, role: Role) {
  const id = randomUUID();
  const user = await prisma.user.create({
    data: { email: `member-${id}@test.pg`, name: `Member ${role}`, passwordHash: await hashPassword(PASSWORD) },
  });
  await withTenant(tenantId, (tx) =>
    tx.membership.create({ data: { tenantId, userId: user.id, role } })
  );
  const { token } = await createSession(user.id, tenantId, {});
  return { user, token, password: PASSWORD };
}

export async function createClientRow(tenantId: string, name = `Client ${randomUUID().slice(0, 8)}`) {
  return withTenant(tenantId, (tx) =>
    tx.client.create({ data: { tenantId, type: "INDIVIDUAL", name } })
  );
}

export async function createMatterRow(tenantId: string, clientId: string, reference = `MAT-${randomUUID().slice(0, 8)}`) {
  return withTenant(tenantId, (tx) =>
    tx.matter.create({
      data: { tenantId, clientId, reference, title: "Test matter", status: "OPEN", openedAt: new Date() },
    })
  );
}

export function authHeader(token: string) {
  return { authorization: `Bearer ${token}` };
}

export async function inject(
  app: FastifyInstance,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  url: string,
  token?: string,
  payload?: unknown
) {
  return app.inject({
    method,
    url,
    headers: token ? authHeader(token) : {},
    payload: payload === undefined ? undefined : (payload as object),
  });
}

export async function uploadFile(
  app: FastifyInstance,
  token: string,
  url: string,
  filename: string,
  content: Buffer,
  mime = "text/plain"
) {
  const boundary = `----dl360${randomUUID()}`;
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`
    ),
    content,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return app.inject({
    method: "POST",
    url,
    headers: {
      ...authHeader(token),
      "content-type": `multipart/form-data; boundary=${boundary}`,
    },
    payload: body,
  });
}

export async function cleanupFirm(tenantId: string) {
  await prisma.session.deleteMany({ where: { tenantId } }).catch(() => undefined);
  await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
}

import type { FastifyInstance } from "fastify";
import { Prisma, prisma, withTenant } from "../lib/tenant-db";

const ROLES = ["ADMIN", "PARTNER", "LAWYER", "PARALEGAL", "FINANCE", "CLIENT"] as const;
const PLANS = ["TRIAL", "STARTER", "PROFESSIONAL", "ENTERPRISE"] as const;

const UUID_PATTERN =
  "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";

const idParams = {
  type: "object",
  required: ["id"],
  properties: { id: { type: "string", pattern: UUID_PATTERN } },
} as const;

function serializeAudit<T extends { id: bigint }>(row: T) {
  return { ...row, id: row.id.toString() };
}

export async function registerApi(app: FastifyInstance) {
  app.get("/api/health", async (request, reply) => {
    // Health must prove the app_user can actually read tenant data, not just
    // that the socket is open. `SELECT 1` succeeds even with zero table grants,
    // which masked a 500 on /api/tenants in production.
    try {
      const [{ count }] = await prisma.$queryRaw<{ count: bigint }[]>`
        SELECT count(*)::bigint AS count FROM "Tenant"`;
      return { status: "ok", db: "ok", tenants: Number(count) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      request.log.error({ err: message }, "health check failed");
      return reply.code(503).send({ status: "degraded", db: "unreachable" });
    }
  });

  app.get("/api/tenants", async () => {
    const tenants = await prisma.tenant.findMany({ orderBy: { createdAt: "desc" } });
    return { tenants };
  });

  app.post<{ Body: { name: string; slug: string; plan?: (typeof PLANS)[number]; currency?: string } }>(
    "/api/tenants",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["name", "slug"],
          properties: {
            name: { type: "string", minLength: 1, maxLength: 200 },
            slug: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$" },
            plan: { type: "string", enum: [...PLANS] },
            currency: { type: "string", pattern: "^[A-Z]{3}$" },
          },
        },
      },
    },
    async (request, reply) => {
      const { name, slug, plan, currency } = request.body;
      const tenant = await prisma.tenant.create({
        data: { name, slug, plan: plan ?? "TRIAL", currency: currency ?? "PGK" },
      });
      // Every mutation must leave an audit trail. The Tenant table itself has
      // no RLS, so the audit entry is written inside the new tenant's scope.
      await withTenant(tenant.id, (tx) =>
        tx.auditLog.create({
          data: {
            tenantId: tenant.id,
            action: "TENANT_CREATED",
            entity: "Tenant",
            entityId: tenant.id,
            detail: { name, slug, plan: tenant.plan, currency: tenant.currency },
          },
        })
      );
      return reply.code(201).send({ tenant });
    }
  );

  app.get<{ Params: { id: string } }>("/api/tenants/:id", { schema: { params: idParams } }, async (request, reply) => {
    const { id } = request.params;
    const tenant = await prisma.tenant.findUnique({ where: { id } });
    if (!tenant) return reply.code(404).send({ error: "Tenant not found" });
    const counts = await withTenant(id, async (tx) => {
      const members = await tx.membership.count();
      const auditEntries = await tx.auditLog.count();
      return { members, auditEntries };
    });
    return { tenant, counts };
  });

  app.get<{ Params: { id: string } }>(
    "/api/tenants/:id/members",
    { schema: { params: idParams } },
    async (request) => {
      const members = await withTenant(request.params.id, (tx) =>
        tx.membership.findMany({
          include: { user: { select: { id: true, email: true, name: true } } },
          orderBy: { user: { name: "asc" } },
        })
      );
      return { members };
    }
  );

  app.post<{ Params: { id: string }; Body: { userId: string; role: (typeof ROLES)[number] } }>(
    "/api/tenants/:id/members",
    {
      schema: {
        params: idParams,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["userId", "role"],
          properties: {
            userId: { type: "string", pattern: UUID_PATTERN },
            role: { type: "string", enum: [...ROLES] },
          },
        },
      },
    },
    async (request, reply) => {
      const { id } = request.params;
      const { userId, role } = request.body;
      const membership = await withTenant(id, async (tx) => {
        const m = await tx.membership.create({ data: { tenantId: id, userId, role } });
        await tx.auditLog.create({
          data: {
            tenantId: id,
            action: "MEMBER_ADDED",
            entity: "Membership",
            entityId: m.id,
            detail: { userId, role },
          },
        });
        return m;
      });
      return reply.code(201).send({ membership });
    }
  );

  app.get<{ Params: { id: string } }>(
    "/api/tenants/:id/audit",
    { schema: { params: idParams } },
    async (request) => {
      const entries = await withTenant(request.params.id, (tx) =>
        tx.auditLog.findMany({ orderBy: { createdAt: "desc" }, take: 100 })
      );
      return { entries: entries.map(serializeAudit) };
    }
  );

  app.post<{
    Params: { id: string };
    Body: { action: string; entity: string; entityId?: string; actorId?: string; detail?: object };
  }>(
    "/api/tenants/:id/audit",
    {
      schema: {
        params: idParams,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["action", "entity"],
          properties: {
            action: { type: "string", minLength: 1, maxLength: 100 },
            entity: { type: "string", minLength: 1, maxLength: 100 },
            entityId: { type: "string", maxLength: 100 },
            actorId: { type: "string", pattern: UUID_PATTERN },
            detail: { type: "object" },
          },
        },
      },
    },
    async (request, reply) => {
      const { id } = request.params;
      const { action, entity, entityId, actorId, detail } = request.body;
      const entry = await withTenant(id, (tx) =>
        tx.auditLog.create({
          data: {
            tenantId: id,
            action,
            entity,
            entityId: entityId ?? null,
            actorId: actorId ?? null,
            detail: (detail ?? {}) as Prisma.InputJsonValue,
          },
        })
      );
      return reply.code(201).send({ entry: serializeAudit(entry) });
    }
  );

  app.get("/api/users", async () => {
    const users = await prisma.user.findMany({
      select: { id: true, email: true, name: true, createdAt: true },
      orderBy: { name: "asc" },
    });
    return { users };
  });
}

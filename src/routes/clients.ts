import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma, withTenant } from "../lib/tenant-db";
import { hashPassword, requireAuth } from "../lib/auth";
import { assertPermission } from "../lib/permissions";
import { assertWithinLimit } from "../lib/access";
import { badRequest, conflict, notFound } from "../lib/errors";
import { parse, passwordSchema, zEmail, zPngPhone, zUuid } from "../lib/validation";
import { audit, paging, skipTake, toJson } from "./helpers";
import { conflictMatches, resultFor } from "../services/conflicts";

const CLIENT_TYPES = ["INDIVIDUAL", "ORGANISATION"] as const;
const KYC_STATUSES = ["PENDING", "VERIFIED", "REJECTED", "EXPIRED"] as const;

export async function registerClientRoutes(app: FastifyInstance) {
  app.get("/api/clients", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "client:read");
    const q = paging(request.query);
    const rows = await withTenant(ctx.tenantId, (tx) =>
      tx.client.findMany({
        where: {
          active: true,
          ...(q.q
            ? { OR: [{ name: { contains: q.q, mode: "insensitive" } }, { email: { contains: q.q, mode: "insensitive" } }] }
            : {}),
        },
        include: { _count: { select: { matters: true } } },
        orderBy: { name: "asc" },
        ...skipTake(q),
      })
    );
    return { clients: rows };
  });

  app.post("/api/clients", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "client:write");
    const body = parse(
      z.object({
        type: z.enum(CLIENT_TYPES),
        name: z.string().trim().min(1).max(200),
        tradingName: z.string().trim().max(200).optional(),
        email: zEmail.optional(),
        phone: zPngPhone.optional(),
        address: z.string().max(400).optional(),
        taxExempt: z.boolean().optional(),
        notes: z.string().max(4000).optional(),
        overrideConflict: z.boolean().optional(),
        overrideReason: z.string().max(1000).optional(),
      }),
      request.body
    );

    const outcome = await withTenant(ctx.tenantId, async (tx) => {
      const matches = await conflictMatches(tx, body.name);
      const result = resultFor(matches, body.name);
      if (result === "CONFLICT" && !body.overrideConflict) {
        return { blocked: true as const, result, matches };
      }
      if (body.overrideConflict) {
        if (!body.overrideReason) throw badRequest("An override reason is required");
        if (ctx.role !== "ADMIN" && ctx.role !== "PARTNER") {
          throw badRequest("Only a partner or administrator can override a conflict");
        }
      }
      const client = await tx.client.create({
        data: {
          tenantId: ctx.tenantId,
          type: body.type,
          name: body.name,
          tradingName: body.tradingName ?? null,
          email: body.email ?? null,
          phone: body.phone ?? null,
          address: body.address ?? null,
          taxExempt: body.taxExempt ?? false,
          notes: body.notes ?? null,
          createdBy: ctx.userId,
        },
      });
      await tx.conflictCheck.create({
        data: {
          tenantId: ctx.tenantId,
          clientId: client.id,
          query: body.name,
          result: body.overrideConflict ? "WAIVED" : result,
          matches: toJson(matches),
          checkedBy: ctx.userId,
          notes: body.overrideReason ?? null,
        },
      });
      await audit(tx, request, "CLIENT_CREATED", "Client", client.id, {
        name: body.name,
        conflictResult: body.overrideConflict ? "WAIVED" : result,
      });
      return { blocked: false as const, client, result, matches };
    });

    if (outcome.blocked) {
      return reply.code(409).send({
        error: "Potential conflict of interest detected",
        code: "CONFLICT",
        result: outcome.result,
        matches: outcome.matches,
      });
    }
    return reply.code(201).send({ client: outcome.client, conflict: { result: outcome.result, matches: outcome.matches } });
  });

  app.get<{ Params: { id: string } }>("/api/clients/:id", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "client:read");
    const client = await withTenant(ctx.tenantId, (tx) =>
      tx.client.findFirst({
        where: { id: request.params.id },
        include: {
          contacts: true,
          kycRecords: { orderBy: { createdAt: "desc" } },
          matters: { orderBy: { createdAt: "desc" } },
        },
      })
    );
    if (!client) throw notFound("Client not found");
    return { client };
  });

  app.patch<{ Params: { id: string } }>("/api/clients/:id", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "client:write");
    const body = parse(
      z.object({
        name: z.string().trim().min(1).max(200).optional(),
        tradingName: z.string().max(200).optional(),
        email: zEmail.optional(),
        phone: zPngPhone.optional(),
        address: z.string().max(400).optional(),
        taxExempt: z.boolean().optional(),
        notes: z.string().max(4000).optional(),
        active: z.boolean().optional(),
      }),
      request.body
    );
    const client = await withTenant(ctx.tenantId, async (tx) => {
      const existing = await tx.client.findFirst({ where: { id: request.params.id } });
      if (!existing) throw notFound("Client not found");
      const updated = await tx.client.update({ where: { id: existing.id }, data: body });
      await audit(tx, request, "CLIENT_UPDATED", "Client", updated.id, body);
      return updated;
    });
    return { client };
  });

  app.post<{ Params: { id: string } }>("/api/clients/:id/contacts", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "client:write");
    const body = parse(
      z.object({
        name: z.string().min(1).max(160),
        role: z.string().max(80).optional(),
        email: zEmail.optional(),
        phone: zPngPhone.optional(),
        address: z.string().max(400).optional(),
        isPrimary: z.boolean().optional(),
      }),
      request.body
    );
    const contact = await withTenant(ctx.tenantId, async (tx) => {
      const client = await tx.client.findFirst({ where: { id: request.params.id } });
      if (!client) throw notFound("Client not found");
      if (body.isPrimary) {
        await tx.contact.updateMany({ where: { clientId: client.id }, data: { isPrimary: false } });
      }
      const created = await tx.contact.create({ data: { tenantId: ctx.tenantId, clientId: client.id, ...body } });
      await audit(tx, request, "CONTACT_ADDED", "Contact", created.id, { clientId: client.id, name: body.name });
      return created;
    });
    return reply.code(201).send({ contact });
  });

  app.delete<{ Params: { id: string; contactId: string } }>(
    "/api/clients/:id/contacts/:contactId",
    async (request) => {
      const ctx = requireAuth(request);
      assertPermission(ctx, "client:write");
      await withTenant(ctx.tenantId, async (tx) => {
        const contact = await tx.contact.findFirst({
          where: { id: request.params.contactId, clientId: request.params.id },
        });
        if (!contact) throw notFound("Contact not found");
        await tx.contact.delete({ where: { id: contact.id } });
        await audit(tx, request, "CONTACT_REMOVED", "Contact", contact.id, {});
      });
      return { ok: true };
    }
  );

  app.post<{ Params: { id: string } }>("/api/clients/:id/kyc", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "kyc:manage");
    const body = parse(
      z.object({
        documentType: z.string().min(1).max(80),
        reference: z.string().max(120).optional(),
        status: z.enum(KYC_STATUSES).optional(),
        expiresAt: z.coerce.date().optional(),
        notes: z.string().max(2000).optional(),
      }),
      request.body
    );
    const record = await withTenant(ctx.tenantId, async (tx) => {
      const client = await tx.client.findFirst({ where: { id: request.params.id } });
      if (!client) throw notFound("Client not found");
      const created = await tx.kycRecord.create({
        data: {
          tenantId: ctx.tenantId,
          clientId: client.id,
          documentType: body.documentType,
          reference: body.reference ?? null,
          status: body.status ?? "PENDING",
          expiresAt: body.expiresAt ?? null,
          notes: body.notes ?? null,
          verifiedAt: body.status === "VERIFIED" ? new Date() : null,
          verifiedBy: body.status === "VERIFIED" ? ctx.userId : null,
        },
      });
      if (body.status) {
        await tx.client.update({ where: { id: client.id }, data: { kycStatus: body.status } });
      }
      await audit(tx, request, "KYC_RECORDED", "KycRecord", created.id, {
        clientId: client.id,
        documentType: body.documentType,
        status: created.status,
      });
      return created;
    });
    return reply.code(201).send({ kyc: record });
  });

  app.post<{ Params: { id: string } }>("/api/clients/:id/conflict-check", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "conflict:check");
    const body = parse(z.object({ query: z.string().max(300).optional() }), request.body);
    const check = await withTenant(ctx.tenantId, async (tx) => {
      const client = await tx.client.findFirst({ where: { id: request.params.id } });
      if (!client) throw notFound("Client not found");
      const query = body.query?.trim() || client.name;
      const matches = await conflictMatches(tx, query, client.id);
      const result = resultFor(matches, query);
      const created = await tx.conflictCheck.create({
        data: {
          tenantId: ctx.tenantId,
          clientId: client.id,
          query,
          result,
          matches: toJson(matches),
          checkedBy: ctx.userId,
        },
      });
      await audit(tx, request, "CONFLICT_CHECKED", "ConflictCheck", created.id, {
        clientId: client.id,
        result,
        matches: matches.length,
      });
      return { id: created.id, result, matches };
    });
    return reply.code(201).send({ check });
  });

  app.get("/api/conflicts", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "conflict:check");
    const query = String((request.query as Record<string, unknown>).query ?? "").trim();
    if (query.length < 2) return { query, result: "CLEAR", matches: [] };
    const matches = await withTenant(ctx.tenantId, (tx) => conflictMatches(tx, query));
    return { query, result: resultFor(matches, query), matches };
  });

  app.get<{ Params: { id: string } }>("/api/clients/:id/communications", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "client:read");
    const rows = await withTenant(ctx.tenantId, (tx) =>
      tx.communicationLog.findMany({ where: { clientId: request.params.id }, orderBy: { occurredAt: "desc" }, take: 200 })
    );
    return { communications: rows };
  });

  app.post<{ Params: { id: string } }>("/api/clients/:id/communications", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "client:write");
    const body = parse(
      z.object({
        channel: z.string().min(1).max(40),
        direction: z.enum(["INBOUND", "OUTBOUND", "INTERNAL"]),
        subject: z.string().max(200).optional(),
        body: z.string().min(1).max(8000),
        matterId: zUuid.optional(),
        occurredAt: z.coerce.date().optional(),
      }),
      request.body
    );
    const row = await withTenant(ctx.tenantId, async (tx) => {
      const client = await tx.client.findFirst({ where: { id: request.params.id } });
      if (!client) throw notFound("Client not found");
      const created = await tx.communicationLog.create({
        data: {
          tenantId: ctx.tenantId,
          clientId: client.id,
          matterId: body.matterId ?? null,
          channel: body.channel,
          direction: body.direction,
          subject: body.subject ?? null,
          body: body.body,
          occurredAt: body.occurredAt ?? new Date(),
          createdBy: ctx.userId,
        },
      });
      await audit(tx, request, "COMMUNICATION_LOGGED", "CommunicationLog", created.id, {
        clientId: client.id,
        channel: body.channel,
      });
      return created;
    });
    return reply.code(201).send({ communication: row });
  });

  app.post<{ Params: { id: string } }>("/api/clients/:id/portal-user", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "portal:manage");
    const body = parse(
      z.object({
        email: zEmail,
        name: z.string().min(1).max(160),
        password: passwordSchema,
      }),
      request.body
    );
    await withTenant(ctx.tenantId, (tx) => assertWithinLimit(tx, ctx.tenantId, "USERS"));
    const existing = await prisma.user.findUnique({ where: { email: body.email } });
    if (existing) throw conflict("A user with that email already exists");
    const client = await withTenant(ctx.tenantId, (tx) => tx.client.findFirst({ where: { id: request.params.id } }));
    if (!client) throw notFound("Client not found");

    const user = await prisma.user.create({
      data: { email: body.email, name: body.name, passwordHash: await hashPassword(body.password), mustChangePass: true },
    });
    try {
      await withTenant(ctx.tenantId, async (tx) => {
        await tx.membership.create({ data: { tenantId: ctx.tenantId, userId: user.id, role: "CLIENT" } });
        await tx.clientPortalLink.create({
          data: { tenantId: ctx.tenantId, clientId: client.id, userId: user.id },
        });
        await audit(tx, request, "PORTAL_USER_CREATED", "ClientPortalLink", user.id, {
          clientId: client.id,
          email: body.email,
        });
      });
    } catch (error) {
      await prisma.user.delete({ where: { id: user.id } }).catch(() => undefined);
      throw error;
    }
    return reply.code(201).send({ user: { id: user.id, email: user.email, name: user.name } });
  });
}

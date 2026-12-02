import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { Prisma, withTenant } from "../lib/tenant-db";
import { requireAuth } from "../lib/auth";
import { assertPermission } from "../lib/permissions";
import { getMatterOrThrow, visibleMatterIds } from "../lib/access";
import { badRequest, forbidden, notFound } from "../lib/errors";
import { parse, zUuid } from "../lib/validation";
import { config } from "../lib/config";
import { deleteObject, readObject, saveObject, signedDownloadToken } from "../lib/storage";
import { audit, toJson } from "./helpers";
import { canClientDownload, getDocumentOrThrow, mergeTemplate } from "../services/documents";

const VISIBILITIES = ["INTERNAL", "CLIENT", "RESTRICTED"] as const;

async function saveUpload(request: FastifyRequest) {
  if (!request.isMultipart()) throw badRequest("Expected multipart/form-data upload");
  const file = await request.file();
  if (!file) throw badRequest("No file supplied");
  const buffer = await file.toBuffer();
  if (buffer.byteLength === 0) throw badRequest("File is empty");
  if (buffer.byteLength > config.uploadMaxBytes) throw badRequest("File exceeds the upload limit");
  const field = (name: string) => {
    const value = file.fields[name];
    return value && typeof value === "object" && "value" in value ? String(value.value) : undefined;
  };
  return { file, buffer, field };
}

export async function registerDocumentRoutes(app: FastifyInstance) {
  app.get("/api/document-templates", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "document:read");
    const templates = await withTenant(ctx.tenantId, (tx) =>
      tx.documentTemplate.findMany({ where: { active: true }, orderBy: { name: "asc" } })
    );
    return { templates };
  });

  app.post("/api/document-templates", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "document:write");
    const body = parse(
      z.object({
        name: z.string().min(1).max(160),
        category: z.string().max(80).optional(),
        body: z.string().min(1).max(100_000),
      }),
      request.body
    );
    const template = await withTenant(ctx.tenantId, async (tx) => {
      const created = await tx.documentTemplate.create({
        data: { tenantId: ctx.tenantId, name: body.name, category: body.category ?? null, body: body.body, createdBy: ctx.userId },
      });
      await audit(tx, request, "DOCUMENT_TEMPLATE_CREATED", "DocumentTemplate", created.id, { name: body.name });
      return created;
    });
    return reply.code(201).send({ template });
  });

  app.post<{ Params: { id: string } }>("/api/document-templates/:id/generate", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "document:write");
    const body = parse(
      z.object({
        matterId: zUuid,
        values: z.record(z.string(), z.string()).optional(),
        visibility: z.enum(VISIBILITIES).optional(),
        name: z.string().max(200).optional(),
      }),
      request.body
    );
    const result = await withTenant(ctx.tenantId, async (tx) => {
      const template = await tx.documentTemplate.findFirst({ where: { id: request.params.id, active: true } });
      if (!template) throw notFound("Template not found");
      const matter = await getMatterOrThrow(tx, ctx, body.matterId, "EDIT");
      const client = await tx.client.findFirst({ where: { id: matter.clientId } });
      const lawyer = matter.responsibleLawyerId
        ? await tx.user.findUnique({ where: { id: matter.responsibleLawyerId } })
        : null;
      const context: Record<string, string> = {
        "firm.name": ctx.tenant.name,
        "firm.address": ctx.tenant.address ?? "",
        "firm.phone": ctx.tenant.phone ?? "",
        "client.name": client?.name ?? "",
        "client.email": client?.email ?? "",
        "client.phone": client?.phone ?? "",
        "client.address": client?.address ?? "",
        "matter.reference": matter.reference,
        "matter.title": matter.title,
        "matter.jurisdiction": matter.jurisdiction ?? "",
        "matter.opposingParty": matter.opposingParty ?? "",
        "lawyer.name": lawyer?.name ?? "",
        today: new Date().toISOString().slice(0, 10),
        ...(body.values ?? {}),
      };
      const merged = mergeTemplate(template.body, context);
      const stored = await saveObject(ctx.tenantId, `${body.name ?? template.name}.txt`, Buffer.from(merged.text, "utf8"));
      const document = await tx.document.create({
        data: {
          tenantId: ctx.tenantId,
          matterId: matter.id,
          templateId: template.id,
          name: body.name ?? template.name,
          category: template.category,
          storageKey: stored.key,
          mimeType: "text/plain; charset=utf-8",
          sizeBytes: stored.sizeBytes,
          visibility: body.visibility ?? "INTERNAL",
          contentText: merged.text,
          createdBy: ctx.userId,
        },
      });
      await tx.documentVersion.create({
        data: {
          tenantId: ctx.tenantId,
          documentId: document.id,
          version: 1,
          storageKey: stored.key,
          sizeBytes: stored.sizeBytes,
          checksum: stored.checksum,
          createdBy: ctx.userId,
        },
      });
      await audit(tx, request, "DOCUMENT_GENERATED", "Document", document.id, {
        templateId: template.id,
        matterId: matter.id,
        missingFields: merged.missing,
      });
      return { document, missingFields: merged.missing };
    });
    return reply.code(201).send(result);
  });

  app.get("/api/documents", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "document:read");
    const query = request.query as Record<string, unknown>;
    const matterId = query.matterId ? String(query.matterId) : undefined;
    const q = String(query.q ?? "").trim();
    const ids = await withTenant(ctx.tenantId, (tx) => visibleMatterIds(tx, ctx));

    const rows = await withTenant(ctx.tenantId, async (tx) => {
      if (!q) {
        return tx.document.findMany({
          where: {
            ...(matterId ? { matterId } : {}),
            ...(ids === null ? {} : { OR: [{ matterId: { in: ids } }, { matterId: null }] }),
          },
          orderBy: { createdAt: "desc" },
          take: 200,
        });
      }
      const filters: Prisma.Sql[] = [Prisma.sql`"tenantId" = ${ctx.tenantId}::uuid`];
      if (matterId) filters.push(Prisma.sql`"matterId" = ${matterId}::uuid`);
      if (ids !== null) {
        filters.push(
          ids.length === 0
            ? Prisma.sql`"matterId" IS NULL`
            : Prisma.sql`("matterId" IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))}) OR "matterId" IS NULL)`
        );
      }
      filters.push(
        Prisma.sql`to_tsvector('english', coalesce(name, '') || ' ' || coalesce("contentText", '')) @@ plainto_tsquery('english', ${q})`
      );
      return tx.$queryRaw<Record<string, unknown>[]>`
        SELECT * FROM "Document" WHERE ${Prisma.join(filters, " AND ")}
        ORDER BY "createdAt" DESC LIMIT 200
      `;
    });
    return {
      documents: (rows as { storageKey: string; id: string }[]).map((row) => ({
        ...row,
        signedUrl: `/api/documents/signed?token=${signedDownloadToken(row.storageKey, ctx.tenantId)}`,
      })),
    };
  });

  app.post<{ Params: { id: string } }>("/api/matters/:id/documents", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "document:write");
    const upload = await saveUpload(request);
    const document = await withTenant(ctx.tenantId, async (tx) => {
      const matter = await getMatterOrThrow(tx, ctx, request.params.id, "EDIT");
      const stored = await saveObject(ctx.tenantId, upload.file.filename, upload.buffer);
      const text = /^text\//.test(upload.file.mimetype) || /\.(txt|md|csv)$/i.test(upload.file.filename)
        ? upload.buffer.toString("utf8").slice(0, 1_000_000)
        : null;
      const visibility = (upload.field("visibility") ?? "INTERNAL") as "INTERNAL" | "CLIENT" | "RESTRICTED";
      const created = await tx.document.create({
        data: {
          tenantId: ctx.tenantId,
          matterId: matter.id,
          name: upload.field("name") ?? upload.file.filename.slice(0, 240),
          category: upload.field("category") ?? null,
          storageKey: stored.key,
          mimeType: upload.file.mimetype || "application/octet-stream",
          sizeBytes: stored.sizeBytes,
          visibility,
          contentText: text,
          createdBy: ctx.userId,
        },
      });
      await tx.documentVersion.create({
        data: {
          tenantId: ctx.tenantId,
          documentId: created.id,
          version: 1,
          storageKey: stored.key,
          sizeBytes: stored.sizeBytes,
          checksum: stored.checksum,
          createdBy: ctx.userId,
        },
      });
      await audit(tx, request, "DOCUMENT_UPLOADED", "Document", created.id, {
        matterId: matter.id,
        name: created.name,
        sizeBytes: created.sizeBytes,
      });
      return created;
    });
    return reply.code(201).send({
      document: { ...document, signedUrl: `/api/documents/signed?token=${signedDownloadToken(document.storageKey, ctx.tenantId)}` },
    });
  });

  app.get<{ Params: { id: string } }>("/api/documents/:id", async (request) => {
    const ctx = requireAuth(request);
    const document = await withTenant(ctx.tenantId, (tx) => getDocumentOrThrow(tx, ctx, request.params.id, "VIEW"));
    const versions = await withTenant(ctx.tenantId, (tx) =>
      tx.documentVersion.findMany({ where: { documentId: document.id }, orderBy: { version: "desc" } })
    );
    return {
      document: {
        ...document,
        versions,
        signedUrl: `/api/documents/signed?token=${signedDownloadToken(document.storageKey, ctx.tenantId)}`,
      },
    };
  });

  app.get<{ Params: { id: string } }>("/api/documents/:id/download", async (request, reply) => {
    const ctx = requireAuth(request);
    const document = await withTenant(ctx.tenantId, async (tx) => {
      const row = await getDocumentOrThrow(tx, ctx, request.params.id, "VIEW");
      if (!(await canClientDownload(tx, ctx, row.id))) throw forbidden("Download is not permitted");
      return row;
    });
    const buffer = await readObject(document.storageKey);
    reply.header("content-type", document.mimeType);
    reply.header("content-disposition", `attachment; filename="${document.name.replace(/"/g, "")}"`);
    return reply.send(buffer);
  });

  app.get("/api/documents/signed", async (request, reply) => {
    const token = String((request.query as Record<string, unknown>).token ?? "");
    if (!token) throw badRequest("Missing download token");
    const { verifyDownloadToken } = await import("../lib/storage");
    const { key } = verifyDownloadToken(token);
    const buffer = await readObject(key);
    reply.header("content-type", "application/octet-stream");
    reply.header("content-disposition", `attachment; filename="${key.split("/").pop() ?? "download"}"`);
    return reply.send(buffer);
  });

  app.post<{ Params: { id: string } }>("/api/documents/:id/versions", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "document:write");
    const upload = await saveUpload(request);
    const document = await withTenant(ctx.tenantId, async (tx) => {
      const existing = await getDocumentOrThrow(tx, ctx, request.params.id, "EDIT");
      const stored = await saveObject(ctx.tenantId, upload.file.filename, upload.buffer);
      const text = /^text\//.test(upload.file.mimetype) ? upload.buffer.toString("utf8").slice(0, 1_000_000) : existing.contentText;
      const version = existing.version + 1;
      const updated = await tx.document.update({
        where: { id: existing.id },
        data: {
          storageKey: stored.key,
          sizeBytes: stored.sizeBytes,
          version,
          contentText: text,
          mimeType: upload.file.mimetype || existing.mimeType,
        },
      });
      await tx.documentVersion.create({
        data: {
          tenantId: ctx.tenantId,
          documentId: existing.id,
          version,
          storageKey: stored.key,
          sizeBytes: stored.sizeBytes,
          checksum: stored.checksum,
          createdBy: ctx.userId,
        },
      });
      await audit(tx, request, "DOCUMENT_VERSION_ADDED", "Document", existing.id, { version });
      return updated;
    });
    return reply.code(201).send({ document });
  });

  app.patch<{ Params: { id: string } }>("/api/documents/:id", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "document:write");
    const body = parse(
      z.object({
        name: z.string().min(1).max(240).optional(),
        category: z.string().max(80).nullable().optional(),
        visibility: z.enum(VISIBILITIES).optional(),
        retentionUntil: z.coerce.date().nullable().optional(),
      }),
      request.body
    );
    const document = await withTenant(ctx.tenantId, async (tx) => {
      const existing = await getDocumentOrThrow(tx, ctx, request.params.id, "EDIT");
      const updated = await tx.document.update({ where: { id: existing.id }, data: body });
      await audit(tx, request, "DOCUMENT_UPDATED", "Document", updated.id, body);
      return updated;
    });
    return { document };
  });

  app.post<{ Params: { id: string } }>("/api/documents/:id/share", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "document:write");
    const body = parse(
      z.object({ userId: zUuid.optional(), clientId: zUuid.optional(), canDownload: z.boolean().optional() }),
      request.body
    );
    if (!body.userId && !body.clientId) throw badRequest("Specify a user or client to share with");
    const share = await withTenant(ctx.tenantId, async (tx) => {
      const existing = await getDocumentOrThrow(tx, ctx, request.params.id, "EDIT");
      const created = await tx.documentShare.create({
        data: {
          tenantId: ctx.tenantId,
          documentId: existing.id,
          userId: body.userId ?? null,
          clientId: body.clientId ?? null,
          canDownload: body.canDownload ?? true,
        },
      });
      await audit(tx, request, "DOCUMENT_SHARED", "DocumentShare", created.id, {
        documentId: existing.id,
        userId: body.userId ?? null,
        clientId: body.clientId ?? null,
      });
      return created;
    });
    return reply.code(201).send({ share });
  });

  app.delete<{ Params: { id: string } }>("/api/documents/:id", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "document:write");
    await withTenant(ctx.tenantId, async (tx) => {
      const existing = await getDocumentOrThrow(tx, ctx, request.params.id, "EDIT");
      if (existing.retentionUntil && existing.retentionUntil > new Date()) {
        throw badRequest("Document is under a retention policy and cannot be deleted yet");
      }
      await tx.document.delete({ where: { id: existing.id } });
      await deleteObject(existing.storageKey);
      await audit(tx, request, "DOCUMENT_DELETED", "Document", existing.id, { name: existing.name });
    });
    return { ok: true };
  });
}

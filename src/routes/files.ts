import type { FastifyInstance } from "fastify";
import { withTenant } from "../lib/tenant-db";
import { requireAuth } from "../lib/auth";
import { assertPermission } from "../lib/permissions";
import { getMatterOrThrow } from "../lib/access";
import { badRequest, notFound } from "../lib/errors";
import { config } from "../lib/config";
import { deleteObject, readObject, saveObject, signedDownloadToken, verifyDownloadToken } from "../lib/storage";
import { audit } from "./helpers";

export async function registerFileRoutes(app: FastifyInstance) {
  app.post<{ Params: { id: string } }>("/api/matters/:id/files", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "file:write");
    if (!request.isMultipart()) throw badRequest("Expected multipart/form-data upload");
    const data = await request.file();
    if (!data) throw badRequest("No file supplied");
    const buffer = await data.toBuffer();
    if (buffer.byteLength === 0) throw badRequest("File is empty");
    if (buffer.byteLength > config.uploadMaxBytes) throw badRequest("File exceeds the upload limit");
    const category = typeof data.fields.category === "object" && "value" in data.fields.category
      ? String(data.fields.category.value)
      : undefined;

    const file = await withTenant(ctx.tenantId, async (tx) => {
      const matter = await getMatterOrThrow(tx, ctx, request.params.id, "EDIT");
      const stored = await saveObject(ctx.tenantId, data.filename, buffer);
      const created = await tx.caseFile.create({
        data: {
          tenantId: ctx.tenantId,
          matterId: matter.id,
          filename: data.filename.slice(0, 240),
          mimeType: data.mimetype || "application/octet-stream",
          sizeBytes: stored.sizeBytes,
          storageKey: stored.key,
          checksum: stored.checksum,
          category: category?.slice(0, 80) ?? null,
          uploadedBy: ctx.userId,
        },
      });
      await audit(tx, request, "CASE_FILE_UPLOADED", "CaseFile", created.id, {
        matterId: matter.id,
        filename: created.filename,
        sizeBytes: created.sizeBytes,
      });
      return created;
    });
    return reply.code(201).send({
      file: { ...file, signedUrl: `/api/files/signed?token=${signedDownloadToken(file.storageKey, ctx.tenantId)}` },
    });
  });

  app.get<{ Params: { id: string } }>("/api/matters/:id/files", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "file:read");
    const files = await withTenant(ctx.tenantId, async (tx) => {
      await getMatterOrThrow(tx, ctx, request.params.id, "VIEW");
      return tx.caseFile.findMany({ where: { matterId: request.params.id }, orderBy: { createdAt: "desc" } });
    });
    return {
      files: files.map((f) => ({
        ...f,
        signedUrl: `/api/files/signed?token=${signedDownloadToken(f.storageKey, ctx.tenantId)}`,
      })),
    };
  });

  app.get<{ Params: { id: string } }>("/api/files/:id", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "file:read");
    const file = await withTenant(ctx.tenantId, async (tx) => {
      const row = await tx.caseFile.findFirst({ where: { id: request.params.id } });
      if (!row) throw notFound("File not found");
      await getMatterOrThrow(tx, ctx, row.matterId, "VIEW");
      return row;
    });
    return { file: { ...file, signedUrl: `/api/files/signed?token=${signedDownloadToken(file.storageKey, ctx.tenantId)}` } };
  });

  app.get<{ Params: { id: string } }>("/api/files/:id/download", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "file:read");
    const file = await withTenant(ctx.tenantId, async (tx) => {
      const row = await tx.caseFile.findFirst({ where: { id: request.params.id } });
      if (!row) throw notFound("File not found");
      await getMatterOrThrow(tx, ctx, row.matterId, "VIEW");
      return row;
    });
    const buffer = await readObject(file.storageKey);
    reply.header("content-type", file.mimeType);
    reply.header("content-disposition", `attachment; filename="${file.filename.replace(/"/g, "")}"`);
    return reply.send(buffer);
  });

  app.get("/api/files/signed", async (request, reply) => {
    const token = String((request.query as Record<string, unknown>).token ?? "");
    if (!token) throw badRequest("Missing download token");
    const { key } = verifyDownloadToken(token);
    const buffer = await readObject(key);
    reply.header("content-type", "application/octet-stream");
    reply.header("content-disposition", `attachment; filename="${key.split("/").pop() ?? "download"}"`);
    return reply.send(buffer);
  });

  app.delete<{ Params: { id: string } }>("/api/files/:id", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "file:write");
    await withTenant(ctx.tenantId, async (tx) => {
      const row = await tx.caseFile.findFirst({ where: { id: request.params.id } });
      if (!row) throw notFound("File not found");
      await getMatterOrThrow(tx, ctx, row.matterId, "EDIT");
      await tx.caseFile.delete({ where: { id: row.id } });
      await deleteObject(row.storageKey);
      await audit(tx, request, "CASE_FILE_DELETED", "CaseFile", row.id, { filename: row.filename });
    });
    return { ok: true };
  });
}

import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { withTenant } from "../lib/tenant-db";
import { requireAuth } from "../lib/auth";
import { assertPermission } from "../lib/permissions";
import { assertWithinLimit, getMatterOrThrow } from "../lib/access";
import { badRequest, forbidden, notFound } from "../lib/errors";
import { parse, zUuid } from "../lib/validation";
import { AI_DRAFT_LABEL, getAiProvider, type AiSource } from "../lib/ai/provider";
import { config } from "../lib/config";
import { saveObject, signedDownloadToken } from "../lib/storage";
import { audit, toJson } from "./helpers";

const KINDS = ["SUMMARY", "CHRONOLOGY", "CLASSIFY", "DRAFT", "SEARCH", "GENERAL"] as const;

export async function registerAiRoutes(app: FastifyInstance) {
  app.get("/api/ai/status", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "ai:use");
    const settings = (ctx.tenant.settings ?? {}) as { features?: { ai?: boolean } };
    return {
      enabled: settings.features?.ai !== false,
      provider: config.ai.provider,
      model: config.ai.model,
      label: AI_DRAFT_LABEL,
    };
  });

  app.post("/api/ai/assist", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "ai:use");
    const settings = (ctx.tenant.settings ?? {}) as { features?: { ai?: boolean } };
    if (settings.features?.ai === false) throw forbidden("AI is disabled for this firm");

    const body = parse(
      z.object({
        kind: z.enum(KINDS),
        matterId: zUuid,
        prompt: z.string().min(1).max(8000),
        documentIds: z.array(zUuid).max(50).optional(),
      }),
      request.body
    );

    await withTenant(ctx.tenantId, (tx) => assertWithinLimit(tx, ctx.tenantId, "AI_REQUESTS"));

    const result = await withTenant(ctx.tenantId, async (tx) => {
      const matter = await getMatterOrThrow(tx, ctx, body.matterId, "VIEW");
      const client = await tx.client.findFirst({ where: { id: matter.clientId } });

      const documents = await tx.document.findMany({
        where: { matterId: matter.id, ...(body.documentIds ? { id: { in: body.documentIds } } : {}) },
        orderBy: { createdAt: "desc" },
        take: 100,
      });
      const shares = ctx.userId
        ? await tx.documentShare.findMany({
            where: { userId: ctx.userId, documentId: { in: documents.map((d) => d.id) } },
          })
        : [];
      const shared = new Set(shares.map((s) => s.documentId));
      const privileged = ctx.role === "ADMIN" || ctx.role === "PARTNER";
      const allowedDocuments = documents.filter(
        (doc) =>
          doc.visibility !== "RESTRICTED" ||
          privileged ||
          (doc.createdBy && doc.createdBy === ctx.userId) ||
          shared.has(doc.id)
      );
      if (body.documentIds && allowedDocuments.length !== body.documentIds.length) {
        throw forbidden("One or more documents are not accessible");
      }

      const [caseFiles, notes, timeEntries] = await Promise.all([
        tx.caseFile.findMany({ where: { matterId: matter.id }, orderBy: { createdAt: "desc" }, take: 20 }),
        tx.matterNote.findMany({ where: { matterId: matter.id, visibility: "INTERNAL" }, orderBy: { createdAt: "desc" }, take: 30 }),
        tx.timeEntry.findMany({ where: { matterId: matter.id }, orderBy: { date: "desc" }, take: 30 }),
      ]);

      const sources: AiSource[] = [
        {
          id: `matter:${matter.id}`,
          type: "matter" as const,
          name: matter.reference,
          excerpt: `${matter.title}. ${matter.description ?? ""}`.trim(),
        },
        ...allowedDocuments.map((doc) => ({
          id: `document:${doc.id}`,
          type: "document" as const,
          name: doc.name,
          excerpt: (doc.contentText ?? doc.name).slice(0, 4000),
          date: doc.createdAt.toISOString().slice(0, 10),
        })),
        ...caseFiles.map((file) => ({
          id: `casefile:${file.id}`,
          type: "casefile" as const,
          name: file.filename,
          excerpt: `Case file ${file.filename} (${file.mimeType}, ${file.sizeBytes} bytes)`,
          date: file.createdAt.toISOString().slice(0, 10),
        })),
        ...notes.map((note) => ({
          id: `note:${note.id}`,
          type: "note" as const,
          name: "Matter note",
          excerpt: note.body.slice(0, 2000),
          date: note.createdAt.toISOString().slice(0, 10),
        })),
        ...timeEntries.map((entry) => ({
          id: `time:${entry.id}`,
          type: "time" as const,
          name: `Attendance ${entry.date.toISOString().slice(0, 10)}`,
          excerpt: entry.narrative.slice(0, 1000),
          date: entry.date.toISOString().slice(0, 10),
        })),
      ].slice(0, 80);

      if (sources.length === 0) throw badRequest("The matter file has no citable material");

      const provider = getAiProvider();
      const aiResult = await provider.complete({
        kind: body.kind,
        prompt: body.prompt,
        system: `Client: ${client?.name ?? "unknown"}. Matter: ${matter.reference}.`,
        sources,
      });

      const interaction = await tx.aiInteraction.create({
        data: {
          tenantId: ctx.tenantId,
          userId: ctx.userId!,
          kind: body.kind,
          matterId: matter.id,
          prompt: body.prompt,
          output: aiResult.output,
          model: aiResult.model,
          provider: aiResult.provider,
          sources: toJson(sources),
          status: "DRAFT",
        },
      });
      await audit(tx, request, "AI_ASSISTED", "AiInteraction", interaction.id, {
        kind: body.kind,
        matterId: matter.id,
        sources: sources.length,
        provider: aiResult.provider,
      });
      return { interaction, sources, label: AI_DRAFT_LABEL };
    });
    return reply.code(201).send(result);
  });

  app.get("/api/ai/interactions", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "ai:use");
    const matterId = (request.query as Record<string, unknown>).matterId;
    if (matterId) {
      await withTenant(ctx.tenantId, (tx) => getMatterOrThrow(tx, ctx, String(matterId), "VIEW"));
    }
    const interactions = await withTenant(ctx.tenantId, (tx) =>
      tx.aiInteraction.findMany({
        where: {
          ...(matterId ? { matterId: String(matterId) } : {}),
          ...(ctx.userId ? { userId: ctx.userId } : {}),
        },
        orderBy: { createdAt: "desc" },
        take: 100,
      })
    );
    return { interactions, label: AI_DRAFT_LABEL };
  });

  app.post<{ Params: { id: string } }>("/api/ai/interactions/:id/accept", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "ai:use");
    const body = parse(
      z.object({
        name: z.string().min(1).max(240).optional(),
        visibility: z.enum(["INTERNAL", "CLIENT", "RESTRICTED"]).optional(),
        category: z.string().max(80).optional(),
      }),
      request.body
    );
    const result = await withTenant(ctx.tenantId, async (tx) => {
      const interaction = await tx.aiInteraction.findFirst({ where: { id: request.params.id } });
      if (!interaction) throw notFound("AI interaction not found");
      if (interaction.status !== "DRAFT") throw badRequest("This draft has already been actioned");
      if (!interaction.matterId) throw badRequest("AI output is not linked to a matter");
      const matter = await getMatterOrThrow(tx, ctx, interaction.matterId, "EDIT");
      const content = `${AI_DRAFT_LABEL}\n\n${interaction.output}`;
      const name = body.name ?? `AI draft — ${matter.reference}`;
      const stored = await saveObject(ctx.tenantId, `${name}.txt`, Buffer.from(content, "utf8"));
      const document = await tx.document.create({
        data: {
          tenantId: ctx.tenantId,
          matterId: matter.id,
          name,
          category: body.category ?? "AI_DRAFT",
          storageKey: stored.key,
          mimeType: "text/plain; charset=utf-8",
          sizeBytes: stored.sizeBytes,
          visibility: body.visibility ?? "INTERNAL",
          contentText: content,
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
      const updated = await tx.aiInteraction.update({
        where: { id: interaction.id },
        data: { status: "ACCEPTED", acceptedBy: ctx.userId, acceptedAt: new Date() },
      });
      await audit(tx, request, "AI_DRAFT_ACCEPTED", "AiInteraction", interaction.id, {
        documentId: document.id,
        matterId: matter.id,
      });
      return { interaction: updated, document };
    });
    return reply.code(201).send({
      ...result,
      document: {
        ...result.document,
        signedUrl: `/api/documents/signed?token=${signedDownloadToken(result.document.storageKey, ctx.tenantId)}`,
      },
    });
  });

  app.post<{ Params: { id: string } }>("/api/ai/interactions/:id/discard", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "ai:use");
    const interaction = await withTenant(ctx.tenantId, async (tx) => {
      const existing = await tx.aiInteraction.findFirst({ where: { id: request.params.id } });
      if (!existing) throw notFound("AI interaction not found");
      if (existing.status !== "DRAFT") throw badRequest("This draft has already been actioned");
      const updated = await tx.aiInteraction.update({
        where: { id: existing.id },
        data: { status: "DISCARDED", discardedBy: ctx.userId },
      });
      await audit(tx, request, "AI_DRAFT_DISCARDED", "AiInteraction", updated.id, {});
      return updated;
    });
    return { interaction };
  });
}

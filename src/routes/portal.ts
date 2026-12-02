import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { withTenant, type TenantTx } from "../lib/tenant-db";
import { requireAuth, type AuthContext } from "../lib/auth";
import { badRequest, forbidden, notFound } from "../lib/errors";
import { parse, zUuid } from "../lib/validation";
import { audit, notify } from "./helpers";
import { invoiceOutstanding } from "../services/billing";
import { clientTrustBalance } from "../services/trust";
import { canClientDownload, getDocumentOrThrow } from "../services/documents";
import { readObject, signedDownloadToken } from "../lib/storage";

async function portalLink(tx: TenantTx, ctx: AuthContext) {
  if (ctx.role !== "CLIENT" || !ctx.userId) throw forbidden("Client portal access only");
  const link = await tx.clientPortalLink.findFirst({ where: { userId: ctx.userId, active: true } });
  if (!link) throw forbidden("No portal access");
  return link;
}

async function clientMatter(tx: TenantTx, clientId: string, matterId: string) {
  const matter = await tx.matter.findFirst({ where: { id: matterId, clientId } });
  if (!matter) throw notFound("Matter not found");
  return matter;
}

export async function registerPortalRoutes(app: FastifyInstance) {
  app.get("/api/portal/overview", async (request) => {
    const ctx = requireAuth(request);
    return withTenant(ctx.tenantId, async (tx) => {
      const link = await portalLink(tx, ctx);
      const client = await tx.client.findFirst({ where: { id: link.clientId } });
      const matters = await tx.matter.findMany({ where: { clientId: link.clientId }, orderBy: { createdAt: "desc" } });
      const matterIds = matters.map((m) => m.id);
      const invoices = await tx.invoice.findMany({
        where: { clientId: link.clientId, type: "INVOICE", status: { in: ["ISSUED", "PARTIALLY_PAID", "PAID"] } },
      });
      const payments = await tx.payment.findMany({ where: { clientId: link.clientId }, orderBy: { receivedAt: "desc" }, take: 10 });
      const updates = matterIds.length
        ? await tx.matterNote.findMany({
            where: { matterId: { in: matterIds }, visibility: "CLIENT" },
            orderBy: { createdAt: "desc" },
            take: 20,
          })
        : [];
      const upcoming = matterIds.length
        ? await tx.courtDiaryEntry.findMany({
            where: { matterId: { in: matterIds }, scheduledAt: { gte: new Date() }, status: "SCHEDULED" },
            orderBy: { scheduledAt: "asc" },
            take: 10,
          })
        : [];
      const trust = await clientTrustBalance(tx, link.clientId);
      return {
        client,
        matters,
        invoices: invoices.map((i) => ({ ...i, outstandingToea: invoiceOutstanding(i) })),
        payments,
        updates,
        upcoming,
        totals: {
          openMatters: matters.filter((m) => m.status === "OPEN").length,
          outstandingToea: invoices.reduce((sum, i) => sum + invoiceOutstanding(i), 0),
          trustBalanceToea: trust,
        },
      };
    });
  });

  app.get("/api/portal/matters", async (request) => {
    const ctx = requireAuth(request);
    return withTenant(ctx.tenantId, async (tx) => {
      const link = await portalLink(tx, ctx);
      const matters = await tx.matter.findMany({ where: { clientId: link.clientId }, orderBy: { createdAt: "desc" } });
      const lawyers = await tx.lawyerProfile.findMany({
        where: { userId: { in: matters.map((m) => m.responsibleLawyerId).filter((v): v is string => Boolean(v)) } },
      });
      return { matters, lawyerProfiles: lawyers };
    });
  });

  app.get<{ Params: { id: string } }>("/api/portal/matters/:id", async (request) => {
    const ctx = requireAuth(request);
    return withTenant(ctx.tenantId, async (tx) => {
      const link = await portalLink(tx, ctx);
      const matter = await clientMatter(tx, link.clientId, request.params.id);
      const [notes, diary, documents, invoices] = await Promise.all([
        tx.matterNote.findMany({ where: { matterId: matter.id, visibility: "CLIENT" }, orderBy: { createdAt: "desc" } }),
        tx.courtDiaryEntry.findMany({ where: { matterId: matter.id }, orderBy: { scheduledAt: "asc" } }),
        tx.document.findMany({ where: { matterId: matter.id, visibility: "CLIENT" }, orderBy: { createdAt: "desc" } }),
        tx.invoice.findMany({ where: { matterId: matter.id, type: "INVOICE" }, orderBy: { createdAt: "desc" } }),
      ]);
      return {
        matter,
        notes,
        diary,
        documents: documents.map((d) => ({
          ...d,
          signedUrl: `/api/documents/signed?token=${signedDownloadToken(d.storageKey, ctx.tenantId)}`,
        })),
        invoices: invoices.map((i) => ({ ...i, outstandingToea: invoiceOutstanding(i) })),
      };
    });
  });

  app.get("/api/portal/invoices", async (request) => {
    const ctx = requireAuth(request);
    return withTenant(ctx.tenantId, async (tx) => {
      const link = await portalLink(tx, ctx);
      const invoices = await tx.invoice.findMany({
        where: { clientId: link.clientId, type: "INVOICE" },
        orderBy: { createdAt: "desc" },
      });
      const payments = await tx.payment.findMany({ where: { clientId: link.clientId }, orderBy: { receivedAt: "desc" } });
      return {
        invoices: invoices.map((i) => ({ ...i, outstandingToea: invoiceOutstanding(i) })),
        receipts: payments,
      };
    });
  });

  app.get<{ Params: { id: string } }>("/api/portal/invoices/:id", async (request) => {
    const ctx = requireAuth(request);
    return withTenant(ctx.tenantId, async (tx) => {
      const link = await portalLink(tx, ctx);
      const invoice = await tx.invoice.findFirst({
        where: { id: request.params.id, clientId: link.clientId },
        include: { lines: true },
      });
      if (!invoice) throw notFound("Invoice not found");
      if (invoice.status === "DRAFT" || invoice.status === "PENDING_APPROVAL") throw notFound("Invoice not found");
      return { invoice: { ...invoice, outstandingToea: invoiceOutstanding(invoice) } };
    });
  });

  app.get("/api/portal/documents", async (request) => {
    const ctx = requireAuth(request);
    return withTenant(ctx.tenantId, async (tx) => {
      const link = await portalLink(tx, ctx);
      const matters = await tx.matter.findMany({ where: { clientId: link.clientId }, select: { id: true } });
      const matterIds = matters.map((m) => m.id);
      const shares = await tx.documentShare.findMany({ where: { clientId: link.clientId } });
      const documents = await tx.document.findMany({
        where: {
          OR: [
            { matterId: { in: matterIds }, visibility: "CLIENT" },
            { id: { in: shares.map((s) => s.documentId) } },
          ],
        },
        orderBy: { createdAt: "desc" },
      });
      const shareMap = new Map(shares.map((s) => [s.documentId, s]));
      return {
        documents: documents.map((d) => ({
          ...d,
          canDownload: shareMap.get(d.id)?.canDownload ?? true,
          signedUrl: `/api/documents/signed?token=${signedDownloadToken(d.storageKey, ctx.tenantId)}`,
        })),
      };
    });
  });

  app.get<{ Params: { id: string } }>("/api/portal/documents/:id/download", async (request, reply) => {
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

  app.get("/api/portal/appointments", async (request) => {
    const ctx = requireAuth(request);
    return withTenant(ctx.tenantId, async (tx) => {
      const link = await portalLink(tx, ctx);
      const appointments = await tx.appointmentRequest.findMany({
        where: { clientId: link.clientId },
        orderBy: { preferredAt: "asc" },
      });
      return { appointments };
    });
  });

  app.post("/api/portal/appointments", async (request, reply) => {
    const ctx = requireAuth(request);
    const body = parse(
      z.object({
        preferredAt: z.coerce.date(),
        matterId: zUuid.optional(),
        notes: z.string().max(2000).optional(),
      }),
      request.body
    );
    const appointment = await withTenant(ctx.tenantId, async (tx) => {
      const link = await portalLink(tx, ctx);
      if (body.matterId) await clientMatter(tx, link.clientId, body.matterId);
      const created = await tx.appointmentRequest.create({
        data: {
          tenantId: ctx.tenantId,
          clientId: link.clientId,
          matterId: body.matterId ?? null,
          requestedBy: ctx.userId,
          preferredAt: body.preferredAt,
          notes: body.notes ?? null,
        },
      });
      if (body.matterId) {
        const matter = await tx.matter.findFirst({ where: { id: body.matterId } });
        if (matter?.responsibleLawyerId) {
          await notify(tx, {
            tenantId: ctx.tenantId,
            userId: matter.responsibleLawyerId,
            type: "INFO",
            title: "New appointment request",
            body: body.notes ?? undefined,
            link: "#/appointments",
          });
        }
      }
      await audit(tx, request, "PORTAL_APPOINTMENT_REQUESTED", "AppointmentRequest", created.id, {
        clientId: link.clientId,
      });
      return created;
    });
    return reply.code(201).send({ appointment });
  });

  app.get("/api/portal/enquiries", async (request) => {
    const ctx = requireAuth(request);
    return withTenant(ctx.tenantId, async (tx) => {
      const link = await portalLink(tx, ctx);
      const enquiries = await tx.enquiry.findMany({ where: { clientId: link.clientId }, orderBy: { createdAt: "desc" } });
      return { enquiries };
    });
  });

  app.post("/api/portal/enquiries", async (request, reply) => {
    const ctx = requireAuth(request);
    const body = parse(
      z.object({
        subject: z.string().min(1).max(200),
        body: z.string().min(1).max(5000),
        matterId: zUuid.optional(),
      }),
      request.body
    );
    const enquiry = await withTenant(ctx.tenantId, async (tx) => {
      const link = await portalLink(tx, ctx);
      if (body.matterId) await clientMatter(tx, link.clientId, body.matterId);
      const created = await tx.enquiry.create({
        data: {
          tenantId: ctx.tenantId,
          clientId: link.clientId,
          matterId: body.matterId ?? null,
          subject: body.subject,
          body: body.body,
        },
      });
      const members = await tx.membership.findMany({ where: { role: { in: ["ADMIN", "PARTNER"] }, active: true } });
      for (const member of members) {
        await notify(tx, {
          tenantId: ctx.tenantId,
          userId: member.userId,
          type: "INFO",
          title: `Client enquiry: ${body.subject}`,
          link: "#/enquiries",
        });
      }
      await audit(tx, request, "PORTAL_ENQUIRY_CREATED", "Enquiry", created.id, { clientId: link.clientId });
      return created;
    });
    return reply.code(201).send({ enquiry });
  });
}

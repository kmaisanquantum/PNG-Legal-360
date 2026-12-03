import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { createHmac, randomUUID } from "node:crypto";
import { withLookup, withTenant } from "../lib/tenant-db";
import { requireAuth } from "../lib/auth";
import { assertPermission } from "../lib/permissions";
import { getMatterOrThrow } from "../lib/access";
import { badRequest, forbidden, notFound, unauthorized } from "../lib/errors";
import { parse, zEmail, zPositiveMoney, zUuid } from "../lib/validation";
import { config } from "../lib/config";
import { randomToken, safeEqual, sha256 } from "../lib/crypto";
import { amountForMinutes } from "../lib/money";
import { invoiceOutstanding, recordPayment } from "../services/billing";
import { getDocumentOrThrow } from "../services/documents";
import { lookupRate } from "./lawyers";
import { audit, csv, toJson } from "./helpers";

const SCOPES = ["matters:read", "clients:read", "invoices:read", "documents:read", "time:write"] as const;

function verifyHmac(secret: string, payload: string, signature: string | undefined): boolean {
  if (!signature) return false;
  const expected = createHmac("sha256", secret).update(payload).digest("hex");
  return safeEqual(signature, expected) || safeEqual(signature, `sha256=${expected}`);
}

async function tenantForPaymentIntent(reference: string): Promise<string | null> {
  return withLookup("app.payment_reference", reference, async (tx) => {
    const intent = await tx.paymentIntent.findFirst({
      where: { reference },
      select: { tenantId: true },
    });
    return intent?.tenantId ?? null;
  });
}

async function tenantForSignatureRequest(id: string): Promise<string | null> {
  return withLookup("app.signature_request_id", id, async (tx) => {
    const signature = await tx.signatureRequest.findFirst({
      where: { id },
      select: { tenantId: true },
    });
    return signature?.tenantId ?? null;
  });
}

function requireApiKey(request: FastifyRequest, scope: (typeof SCOPES)[number]) {
  const ctx = requireAuth(request);
  if (!ctx.isApiKey) throw forbidden("A scoped API key is required");
  if (!ctx.scopes?.includes(scope)) throw forbidden(`API key is missing the ${scope} scope`);
  return ctx;
}

export async function registerIntegrationRoutes(app: FastifyInstance) {
  // ---------- e-signature ----------
  app.get("/api/integrations/signatures", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "integration:manage");
    const requests = await withTenant(ctx.tenantId, (tx) =>
      tx.signatureRequest.findMany({ orderBy: { createdAt: "desc" }, take: 200 })
    );
    return { requests };
  });

  app.post("/api/integrations/signatures/requests", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "integration:manage");
    const body = parse(
      z.object({
        documentId: zUuid.optional(),
        matterId: zUuid.optional(),
        signers: z.array(z.object({ name: z.string().min(1).max(160), email: zEmail })).min(1).max(20),
      }),
      request.body
    );
    const signature = await withTenant(ctx.tenantId, async (tx) => {
      if (body.documentId) await getDocumentOrThrow(tx, ctx, body.documentId, "VIEW");
      if (body.matterId) await getMatterOrThrow(tx, ctx, body.matterId, "VIEW");
      const created = await tx.signatureRequest.create({
        data: {
          tenantId: ctx.tenantId,
          matterId: body.matterId ?? null,
          documentId: body.documentId ?? null,
          provider: config.esignature.provider,
          providerRef: `ESIGN-${randomUUID()}`,
          signers: toJson(body.signers),
          status: "SENT",
          createdBy: ctx.userId,
        },
      });
      await audit(tx, request, "SIGNATURE_REQUESTED", "SignatureRequest", created.id, {
        documentId: body.documentId ?? null,
        signers: body.signers.length,
      });
      return created;
    });
    return reply.code(201).send({ signature });
  });

  app.post<{ Params: { id: string } }>("/api/integrations/signatures/:id/cancel", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "integration:manage");
    const signature = await withTenant(ctx.tenantId, async (tx) => {
      const existing = await tx.signatureRequest.findFirst({ where: { id: request.params.id } });
      if (!existing) throw notFound("Signature request not found");
      if (["SIGNED", "VOID"].includes(existing.status)) throw badRequest("Signature request cannot be cancelled");
      const updated = await tx.signatureRequest.update({ where: { id: existing.id }, data: { status: "VOID" } });
      await audit(tx, request, "SIGNATURE_CANCELLED", "SignatureRequest", updated.id, {});
      return updated;
    });
    return { signature };
  });

  app.post("/api/integrations/signatures/webhook", async (request, reply) => {
    const payload = JSON.stringify(request.body ?? {});
    const signature =
      (request.headers["x-esignature-signature"] as string | undefined) ??
      (request.headers["x-signature"] as string | undefined);
    if (!verifyHmac(config.esignature.webhookSecret, payload, signature)) {
      request.log.warn("rejected e-signature webhook with bad signature");
      return reply.code(401).send({ error: "Invalid signature" });
    }
    const body = parse(
      z.object({
        requestId: zUuid,
        status: z.enum(["SIGNED", "DECLINED"]),
        signedAt: z.coerce.date().optional(),
      }),
      request.body
    );
    const tenantId = await tenantForSignatureRequest(body.requestId);
    if (!tenantId) return reply.code(404).send({ error: "Unknown request" });
    const result = await withTenant(tenantId, async (tx) => {
      const existing = await tx.signatureRequest.findFirst({ where: { id: body.requestId } });
      if (!existing) throw notFound("Signature request not found");
      const updated = await tx.signatureRequest.update({
        where: { id: existing.id },
        data: { status: body.status },
      });
      await tx.auditLog.create({
        data: {
          tenantId,
          action: `SIGNATURE_${body.status}`,
          entity: "SignatureRequest",
          entityId: updated.id,
          detail: toJson({ signedAt: body.signedAt?.toISOString() ?? null }),
        },
      });
      return updated;
    });
    return { ok: true, signature: { id: result.id, status: result.status } };
  });

  // ---------- payment gateway ----------
  app.get("/api/integrations/payments/intents", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "payment:read");
    const intents = await withTenant(ctx.tenantId, (tx) =>
      tx.paymentIntent.findMany({ orderBy: { createdAt: "desc" }, take: 200 })
    );
    return { intents };
  });

  app.post("/api/integrations/payments/checkout", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "payment:write");
    const body = parse(
      z.object({ invoiceId: zUuid, amountToea: zPositiveMoney.optional() }),
      request.body
    );
    const result = await withTenant(ctx.tenantId, async (tx) => {
      const invoice = await tx.invoice.findFirst({ where: { id: body.invoiceId } });
      if (!invoice) throw notFound("Invoice not found");
      if (!["ISSUED", "PARTIALLY_PAID"].includes(invoice.status)) throw badRequest("Invoice is not payable");
      const amount = body.amountToea ?? invoiceOutstanding(invoice);
      if (amount <= 0 || amount > invoiceOutstanding(invoice)) throw badRequest("Invalid payment amount");
      const reference = `PAY-${randomUUID()}`;
      const intent = await tx.paymentIntent.create({
        data: {
          tenantId: ctx.tenantId,
          invoiceId: invoice.id,
          amountToea: amount,
          provider: config.payments.provider,
          reference,
          status: "PENDING",
          createdBy: ctx.userId,
        },
      });
      await audit(tx, request, "PAYMENT_CHECKOUT_CREATED", "PaymentIntent", intent.id, {
        invoiceId: invoice.id,
        amountToea: amount,
      });
      return intent;
    });
    return reply.code(201).send({
      intent: result,
      reference: result.reference,
      checkoutUrl: `${config.appUrl}/#/pay/${result.reference}`,
    });
  });

  app.post("/api/integrations/payments/webhook", async (request, reply) => {
    const payload = JSON.stringify(request.body ?? {});
    const signature =
      (request.headers["x-payment-signature"] as string | undefined) ??
      (request.headers["x-signature"] as string | undefined);
    if (!verifyHmac(config.payments.webhookSecret, payload, signature)) {
      request.log.warn("rejected payment webhook with bad signature");
      return reply.code(401).send({ error: "Invalid signature" });
    }
    const body = parse(
      z.object({
        reference: z.string().min(3).max(120),
        status: z.enum(["SUCCEEDED", "FAILED"]),
        eventId: z.string().max(200).optional(),
      }),
      request.body
    );
    const tenantId = await tenantForPaymentIntent(body.reference);
    if (!tenantId) return reply.code(404).send({ error: "Unknown payment reference" });

    const result = await withTenant(tenantId, async (tx) => {
      const intent = await tx.paymentIntent.findFirst({ where: { reference: body.reference } });
      if (!intent) throw notFound("Payment intent not found");
      if (intent.status === "SUCCEEDED") return { alreadyProcessed: true, intent };
      const status = body.status === "SUCCEEDED" ? "SUCCEEDED" : "FAILED";
      if (status === "SUCCEEDED") {
        await recordPayment(tx, tenantId, {
          clientId: (await tx.invoice.findFirst({ where: { id: intent.invoiceId } }))!.clientId,
          amountToea: intent.amountToea,
          method: "CARD",
          source: "CLIENT",
          reference: intent.reference,
          allocations: [{ invoiceId: intent.invoiceId, amountToea: intent.amountToea }],
          createdBy: null,
        });
      }
      const updated = await tx.paymentIntent.update({ where: { id: intent.id }, data: { status } });
      await tx.paymentWebhookEvent.create({
        data: {
          tenantId,
          provider: intent.provider,
          eventId: body.eventId ?? null,
          payload: toJson(request.body),
          signatureOk: true,
          status: "PROCESSED",
        },
      });
      await tx.auditLog.create({
        data: {
          tenantId,
          action: `PAYMENT_WEBHOOK_${status}`,
          entity: "PaymentIntent",
          entityId: intent.id,
          detail: toJson({ reference: intent.reference, amountToea: intent.amountToea }),
        },
      });
      return { alreadyProcessed: false, intent: updated };
    });
    return { ok: true, ...result };
  });

  // ---------- accounting export ----------
  app.get("/api/integrations/accounting/export", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "billing:read");
    const query = request.query as Record<string, unknown>;
    const from = query.from ? new Date(String(query.from)) : new Date(Date.UTC(new Date().getUTCFullYear(), 0, 1));
    const to = query.to ? new Date(String(query.to)) : new Date();
    const data = await withTenant(ctx.tenantId, async (tx) => {
      const invoices = await tx.invoice.findMany({
        where: { issueDate: { gte: from, lte: to }, status: { in: ["ISSUED", "PARTIALLY_PAID", "PAID"] } },
        orderBy: { issueDate: "asc" },
      });
      const payments = await tx.payment.findMany({ where: { receivedAt: { gte: from, lte: to } }, orderBy: { receivedAt: "asc" } });
      const clients = await tx.client.findMany({ select: { id: true, name: true } });
      const names = new Map(clients.map((c) => [c.id, c.name]));
      return { invoices, payments, names };
    });
    await withTenant(ctx.tenantId, (tx) => audit(tx, request, "ACCOUNTING_EXPORTED", "Invoice", null, { from, to }));
    if (query.format === "ledger") {
      const lines: Record<string, unknown>[] = [];
      for (const invoice of data.invoices) {
        const date = (invoice.issueDate ?? invoice.createdAt).toISOString().slice(0, 10);
        lines.push(
          { date, account: "1100", description: `AR ${invoice.number}`, debit: invoice.totalToea, credit: 0, tax: 0, client: data.names.get(invoice.clientId) },
          { date, account: "4000", description: `Fees ${invoice.number}`, debit: 0, credit: invoice.subtotalToea, tax: 0, client: data.names.get(invoice.clientId) },
          { date, account: "2200", description: `GST ${invoice.number}`, debit: 0, credit: invoice.gstToea, tax: invoice.gstToea, client: data.names.get(invoice.clientId) }
        );
      }
      for (const payment of data.payments) {
        const date = payment.receivedAt.toISOString().slice(0, 10);
        lines.push(
          { date, account: "1000", description: `Receipt ${payment.reference ?? payment.id}`, debit: payment.amountToea, credit: 0, tax: 0, client: data.names.get(payment.clientId) },
          { date, account: "1100", description: `Receipt ${payment.reference ?? payment.id}`, debit: 0, credit: payment.amountToea, tax: 0, client: data.names.get(payment.clientId) }
        );
      }
      return { lines };
    }
    const rows = [
      ...data.invoices.map((invoice) => ({
        type: "INVOICE",
        number: invoice.number,
        date: (invoice.issueDate ?? invoice.createdAt).toISOString().slice(0, 10),
        client: data.names.get(invoice.clientId) ?? "",
        subtotalToea: invoice.subtotalToea,
        gstToea: invoice.gstToea,
        totalToea: invoice.totalToea,
        paidToea: invoice.amountPaidToea,
        status: invoice.status,
      })),
      ...data.payments.map((payment) => ({
        type: "PAYMENT",
        number: payment.reference ?? payment.id,
        date: payment.receivedAt.toISOString().slice(0, 10),
        client: data.names.get(payment.clientId) ?? "",
        subtotalToea: 0,
        gstToea: 0,
        totalToea: payment.amountToea,
        paidToea: payment.amountToea,
        status: payment.method,
      })),
    ];
    reply.header("content-type", "text/csv; charset=utf-8");
    reply.header("content-disposition", "attachment; filename=accounting-export.csv");
    return csv(rows);
  });

  // ---------- API keys ----------
  app.get("/api/api-keys", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "apikey:manage");
    const keys = await withTenant(ctx.tenantId, (tx) =>
      tx.apiKey.findMany({
        where: { revokedAt: null },
        select: { id: true, name: true, prefix: true, scopes: true, createdAt: true, lastUsedAt: true, expiresAt: true },
        orderBy: { createdAt: "desc" },
      })
    );
    return { apiKeys: keys };
  });

  app.post("/api/api-keys", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "apikey:manage");
    const body = parse(
      z.object({
        name: z.string().min(1).max(120),
        scopes: z.array(z.enum(SCOPES)).min(1).max(SCOPES.length),
        expiresAt: z.coerce.date().optional(),
      }),
      request.body
    );
    const raw = `dl360_${randomToken(24)}`;
    const key = await withTenant(ctx.tenantId, async (tx) => {
      const created = await tx.apiKey.create({
        data: {
          tenantId: ctx.tenantId,
          name: body.name,
          prefix: raw.slice(0, 12),
          keyHash: sha256(raw),
          scopes: body.scopes,
          createdBy: ctx.userId,
          expiresAt: body.expiresAt ?? null,
        },
      });
      await audit(tx, request, "API_KEY_CREATED", "ApiKey", created.id, { name: body.name, scopes: body.scopes });
      return created;
    });
    return reply.code(201).send({
      apiKey: { id: key.id, name: key.name, prefix: key.prefix, scopes: key.scopes },
      key: raw,
    });
  });

  app.delete<{ Params: { id: string } }>("/api/api-keys/:id", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "apikey:manage");
    await withTenant(ctx.tenantId, async (tx) => {
      const key = await tx.apiKey.findFirst({ where: { id: request.params.id } });
      if (!key) throw notFound("API key not found");
      await tx.apiKey.update({ where: { id: key.id }, data: { revokedAt: new Date() } });
      await audit(tx, request, "API_KEY_REVOKED", "ApiKey", key.id, {});
    });
    return { ok: true };
  });

  // ---------- public API v1 ----------
  app.get(
    "/api/v1/matters",
    { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } },
    async (request) => {
      const ctx = requireApiKey(request, "matters:read");
      const matters = await withTenant(ctx.tenantId, (tx) =>
        tx.matter.findMany({
          select: { id: true, reference: true, title: true, status: true, priority: true, openedAt: true },
          orderBy: { createdAt: "desc" },
          take: 200,
        })
      );
      return { data: matters };
    }
  );

  app.get<{ Params: { id: string } }>("/api/v1/matters/:id", async (request) => {
    const ctx = requireApiKey(request, "matters:read");
    const matter = await withTenant(ctx.tenantId, async (tx) => {
      const row = await tx.matter.findFirst({ where: { id: request.params.id } });
      if (!row) throw notFound("Matter not found");
      return row;
    });
    return { data: matter };
  });

  app.get("/api/v1/clients", async (request) => {
    const ctx = requireApiKey(request, "clients:read");
    const clients = await withTenant(ctx.tenantId, (tx) =>
      tx.client.findMany({ select: { id: true, name: true, type: true, email: true, phone: true }, orderBy: { name: "asc" }, take: 200 })
    );
    return { data: clients };
  });

  app.get("/api/v1/invoices", async (request) => {
    const ctx = requireApiKey(request, "invoices:read");
    const invoices = await withTenant(ctx.tenantId, (tx) =>
      tx.invoice.findMany({ orderBy: { createdAt: "desc" }, take: 200 })
    );
    return { data: invoices.map((i) => ({ ...i, outstandingToea: invoiceOutstanding(i) })) };
  });

  app.get("/api/v1/documents", async (request) => {
    const ctx = requireApiKey(request, "documents:read");
    const documents = await withTenant(ctx.tenantId, (tx) =>
      tx.document.findMany({
        where: { visibility: { in: ["INTERNAL", "CLIENT"] } },
        select: { id: true, matterId: true, name: true, category: true, version: true, createdAt: true },
        orderBy: { createdAt: "desc" },
        take: 200,
      })
    );
    return { data: documents };
  });

  app.post("/api/v1/time-entries", async (request, reply) => {
    const ctx = requireApiKey(request, "time:write");
    const body = parse(
      z.object({
        matterId: zUuid,
        date: z.coerce.date(),
        minutes: z.number().int().min(1).max(1440),
        narrative: z.string().min(1).max(2000),
        activityType: z.string().max(60).optional(),
        clientRef: z.string().max(120).optional(),
      }),
      request.body
    );
    const entry = await withTenant(ctx.tenantId, async (tx) => {
      const matter = await tx.matter.findFirst({ where: { id: body.matterId } });
      if (!matter) throw notFound("Matter not found");
      if (body.clientRef) {
        const existing = await tx.timeEntry.findFirst({ where: { clientRef: body.clientRef } });
        if (existing) return existing;
      }
      const rate = await lookupRate(tx, matter.responsibleLawyerId ?? "", body.date, body.activityType ?? "GENERAL");
      const created = await tx.timeEntry.create({
        data: {
          tenantId: ctx.tenantId,
          matterId: matter.id,
          lawyerId: matter.responsibleLawyerId ?? (await tx.membership.findFirst({ where: { role: "LAWYER", active: true } }))!.userId,
          date: body.date,
          minutes: body.minutes,
          activityType: body.activityType ?? "GENERAL",
          narrative: body.narrative,
          rateToea: rate ?? 0,
          billable: true,
          status: "DRAFT",
          clientRef: body.clientRef ?? null,
          createdBy: null,
        },
      });
      await tx.auditLog.create({
        data: {
          tenantId: ctx.tenantId,
          action: "TIME_ENTRY_CREATED_VIA_API",
          entity: "TimeEntry",
          entityId: created.id,
          detail: toJson({ matterId: matter.id, minutes: body.minutes, valueToea: amountForMinutes(body.minutes, created.rateToea) }),
        },
      });
      return created;
    });
    return reply.code(201).send({ data: entry });
  });

  // ---------- court system stub ----------
  app.get("/api/integrations/court/filings", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "integration:manage");
    const filings = await withTenant(ctx.tenantId, (tx) =>
      tx.courtFiling.findMany({ orderBy: { createdAt: "desc" }, take: 200 })
    );
    return { filings };
  });

  app.post("/api/integrations/court/filings", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "integration:manage");
    const body = parse(
      z.object({
        matterId: zUuid,
        courtId: zUuid.optional(),
        documentId: zUuid.optional(),
        title: z.string().min(1).max(240),
      }),
      request.body
    );
    const filing = await withTenant(ctx.tenantId, async (tx) => {
      await getMatterOrThrow(tx, ctx, body.matterId, "VIEW");
      if (body.documentId) await getDocumentOrThrow(tx, ctx, body.documentId, "VIEW");
      const created = await tx.courtFiling.create({
        data: {
          tenantId: ctx.tenantId,
          matterId: body.matterId,
          courtId: body.courtId ?? null,
          documentId: body.documentId ?? null,
          title: body.title,
          status: "QUEUED",
          externalRef: `COURT-${randomUUID()}`,
          payload: toJson({ stub: true, note: "Court integration interface stub — no live court connection." }),
          createdBy: ctx.userId,
        },
      });
      await audit(tx, request, "COURT_FILING_QUEUED", "CourtFiling", created.id, { matterId: body.matterId });
      return created;
    });
    return reply.code(201).send({ filing });
  });

  app.post<{ Params: { id: string } }>("/api/integrations/court/filings/:id/status", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "integration:manage");
    const body = parse(
      z.object({ status: z.enum(["SUBMITTED", "ACCEPTED", "REJECTED"]) }),
      request.body
    );
    const filing = await withTenant(ctx.tenantId, async (tx) => {
      const existing = await tx.courtFiling.findFirst({ where: { id: request.params.id } });
      if (!existing) throw notFound("Court filing not found");
      const updated = await tx.courtFiling.update({ where: { id: existing.id }, data: { status: body.status } });
      await audit(tx, request, "COURT_FILING_STATUS_UPDATED", "CourtFiling", updated.id, { status: body.status });
      return updated;
    });
    return { filing };
  });
}

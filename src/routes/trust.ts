import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { withTenant } from "../lib/tenant-db";
import { requireAuth } from "../lib/auth";
import { assertPermission } from "../lib/permissions";
import { badRequest, forbidden, notFound } from "../lib/errors";
import { parse, zPositiveMoney, zUuid } from "../lib/validation";
import { audit } from "./helpers";
import {
  accountLedgerBalance,
  approveTrustEntry,
  clientTrustBalance,
  createTransfer,
  createTrustEntry,
  rejectTrustEntry,
  reverseTrustEntry,
  trustSummary,
} from "../services/trust";

const ENTRY_TYPES = ["DEPOSIT", "WITHDRAWAL", "TRANSFER_IN", "TRANSFER_OUT"] as const;

export async function registerTrustRoutes(app: FastifyInstance) {
  app.get("/api/trust/accounts", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "trust:read");
    const accounts = await withTenant(ctx.tenantId, (tx) =>
      tx.trustAccount.findMany({ where: { active: true }, orderBy: { name: "asc" } })
    );
    const withBalances = await Promise.all(
      accounts.map(async (account) => ({
        ...account,
        ledgerBalanceToea: await withTenant(ctx.tenantId, (tx) => accountLedgerBalance(tx, account.id)),
      }))
    );
    return { accounts: withBalances };
  });

  app.post("/api/trust/accounts", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "trust:write");
    const body = parse(
      z.object({
        name: z.string().min(1).max(160),
        bankName: z.string().max(160).optional(),
        accountNumberMasked: z.string().max(60).optional(),
        openingBalanceToea: z.number().int().min(0).max(2_147_483_647).optional(),
      }),
      request.body
    );
    const account = await withTenant(ctx.tenantId, async (tx) => {
      const created = await tx.trustAccount.create({
        data: {
          tenantId: ctx.tenantId,
          name: body.name,
          bankName: body.bankName ?? null,
          accountNumberMasked: body.accountNumberMasked ?? null,
          openingBalanceToea: body.openingBalanceToea ?? 0,
        },
      });
      await audit(tx, request, "TRUST_ACCOUNT_CREATED", "TrustAccount", created.id, { name: body.name });
      return created;
    });
    return reply.code(201).send({ account });
  });

  app.get("/api/trust/entries", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "trust:read");
    const query = request.query as Record<string, unknown>;
    const entries = await withTenant(ctx.tenantId, (tx) =>
      tx.trustLedgerEntry.findMany({
        where: {
          ...(query.clientId ? { clientId: String(query.clientId) } : {}),
          ...(query.accountId ? { trustAccountId: String(query.accountId) } : {}),
          ...(query.status ? { status: String(query.status) as never } : {}),
        },
        orderBy: { createdAt: "desc" },
        take: 500,
      })
    );
    return { entries };
  });

  app.post("/api/trust/entries", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "trust:write");
    const body = parse(
      z.object({
        trustAccountId: zUuid,
        clientId: zUuid,
        matterId: zUuid.optional(),
        type: z.enum(ENTRY_TYPES),
        amountToea: zPositiveMoney,
        reference: z.string().max(120).optional(),
        description: z.string().min(1).max(500),
      }),
      request.body
    );
    const entry = await withTenant(ctx.tenantId, async (tx) => {
      const created = await createTrustEntry(tx, ctx.tenantId, { ...body, createdBy: ctx.userId });
      await audit(tx, request, "TRUST_ENTRY_CREATED", "TrustLedgerEntry", created.id, {
        clientId: created.clientId,
        type: created.type,
        amountToea: created.amountToea,
        status: created.status,
      });
      return created;
    });
    return reply.code(201).send({ entry });
  });

  app.post<{ Params: { id: string } }>("/api/trust/entries/:id/approve", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "trust:approve");
    const result = await withTenant(ctx.tenantId, async (tx) => {
      const entry = await tx.trustLedgerEntry.findFirst({ where: { id: request.params.id } });
      if (!entry) throw notFound("Trust entry not found");
      const approved = await approveTrustEntry(tx, ctx.tenantId, entry.id, ctx.userId!);
      await audit(tx, request, "TRUST_ENTRY_APPROVED", "TrustLedgerEntry", entry.id, {
        entries: approved.entries,
        paymentId: approved.payment?.id ?? null,
      });
      if (approved.payment) {
        await audit(tx, request, "INVOICE_PAID_FROM_TRUST", "Payment", approved.payment.id, {
          amountToea: approved.payment.amountToea,
        });
      }
      return approved;
    });
    return result;
  });

  app.post<{ Params: { id: string } }>("/api/trust/entries/:id/reject", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "trust:approve");
    const body = parse(z.object({ reason: z.string().min(1).max(1000) }), request.body);
    const entry = await withTenant(ctx.tenantId, async (tx) => {
      const updated = await rejectTrustEntry(tx, request.params.id, ctx.userId!, body.reason);
      await audit(tx, request, "TRUST_ENTRY_REJECTED", "TrustLedgerEntry", updated.id, { reason: body.reason });
      return updated;
    });
    return { entry };
  });

  app.post<{ Params: { id: string } }>("/api/trust/entries/:id/reverse", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "trust:write");
    const body = parse(z.object({ reason: z.string().min(1).max(1000) }), request.body);
    const entry = await withTenant(ctx.tenantId, async (tx) => {
      const created = await reverseTrustEntry(tx, ctx.tenantId, request.params.id, ctx.userId!, body.reason);
      await audit(tx, request, "TRUST_ENTRY_REVERSAL_CREATED", "TrustLedgerEntry", created.id, {
        reversesEntryId: request.params.id,
        reason: body.reason,
      });
      return created;
    });
    return reply.code(201).send({ entry });
  });

  app.post("/api/trust/transfers", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "trust:write");
    const body = parse(
      z.object({
        trustAccountId: zUuid,
        fromClientId: zUuid,
        toClientId: zUuid,
        amountToea: zPositiveMoney,
        description: z.string().min(1).max(500),
      }),
      request.body
    );
    const result = await withTenant(ctx.tenantId, async (tx) => {
      const created = await createTransfer(tx, ctx.tenantId, { ...body, createdBy: ctx.userId });
      await audit(tx, request, "TRUST_TRANSFER_CREATED", "TrustLedgerEntry", created.out.id, {
        reference: created.reference,
        fromClientId: body.fromClientId,
        toClientId: body.toClientId,
        amountToea: body.amountToea,
      });
      return created;
    });
    return reply.code(201).send(result);
  });

  app.get<{ Params: { clientId: string } }>("/api/trust/clients/:clientId/ledger", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "trust:read");
    const ledger = await withTenant(ctx.tenantId, async (tx) => {
      const client = await tx.client.findFirst({ where: { id: request.params.clientId } });
      if (!client) throw notFound("Client not found");
      const entries = await tx.trustLedgerEntry.findMany({
        where: { clientId: client.id },
        orderBy: { createdAt: "asc" },
      });
      const balance = await clientTrustBalance(tx, client.id);
      return { client, entries, balanceToea: balance };
    });
    return ledger;
  });

  app.get("/api/trust/summary", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "trust:read");
    const summary = await withTenant(ctx.tenantId, (tx) => trustSummary(tx));
    return summary;
  });

  app.get("/api/trust/reconciliations", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "trust:read");
    const rows = await withTenant(ctx.tenantId, (tx) =>
      tx.bankReconciliation.findMany({ orderBy: { statementDate: "desc" }, take: 200 })
    );
    return { reconciliations: rows };
  });

  app.post("/api/trust/reconciliations", async (request, reply) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "trust:write");
    const body = parse(
      z.object({
        trustAccountId: zUuid,
        statementDate: z.coerce.date(),
        statementBalanceToea: z.number().int().min(0).max(2_147_483_647),
        notes: z.string().max(2000).optional(),
      }),
      request.body
    );
    const reconciliation = await withTenant(ctx.tenantId, async (tx) => {
      const account = await tx.trustAccount.findFirst({ where: { id: body.trustAccountId } });
      if (!account) throw notFound("Trust account not found");
      const ledgerBalance = await accountLedgerBalance(tx, body.trustAccountId);
      const difference = body.statementBalanceToea - ledgerBalance;
      const created = await tx.bankReconciliation.create({
        data: {
          tenantId: ctx.tenantId,
          trustAccountId: body.trustAccountId,
          statementDate: body.statementDate,
          statementBalanceToea: body.statementBalanceToea,
          ledgerBalanceToea: ledgerBalance,
          differenceToea: difference,
          status: difference === 0 ? "RECONCILED" : "IN_PROGRESS",
          notes: body.notes ?? null,
          createdBy: ctx.userId,
        },
      });
      await audit(tx, request, "TRUST_RECONCILIATION_CREATED", "BankReconciliation", created.id, {
        differenceToea: difference,
      });
      return created;
    });
    return reply.code(201).send({ reconciliation });
  });

  app.post<{ Params: { id: string } }>("/api/trust/reconciliations/:id/signoff", async (request) => {
    const ctx = requireAuth(request);
    assertPermission(ctx, "trust:approve");
    const body = parse(z.object({ notes: z.string().max(2000).optional() }), request.body);
    const reconciliation = await withTenant(ctx.tenantId, async (tx) => {
      const row = await tx.bankReconciliation.findFirst({ where: { id: request.params.id } });
      if (!row) throw notFound("Reconciliation not found");
      if (row.status === "SIGNED_OFF") throw badRequest("Reconciliation is already signed off");
      if (row.createdBy && row.createdBy === ctx.userId) {
        throw forbidden("The preparer cannot sign off their own reconciliation (maker-checker)");
      }
      const updated = await tx.bankReconciliation.update({
        where: { id: row.id },
        data: {
          status: "SIGNED_OFF",
          signedOffBy: ctx.userId,
          signedOffAt: new Date(),
          notes: body.notes ? `${row.notes ? row.notes + "\n" : ""}${body.notes}` : row.notes,
        },
      });
      await audit(tx, request, "TRUST_RECONCILIATION_SIGNED_OFF", "BankReconciliation", updated.id, {
        differenceToea: updated.differenceToea,
      });
      return updated;
    });
    return { reconciliation };
  });
}

import type { TrustEntryType } from "@prisma/client";
import { randomUUID } from "node:crypto";
import type { TenantTx } from "../lib/tenant-db";
import { badRequest, forbidden, notFound } from "../lib/errors";
import { recordPayment } from "./billing";

const DIRECTION: Record<string, number> = {
  DEPOSIT: 1,
  WITHDRAWAL: -1,
  TRANSFER_IN: 1,
  TRANSFER_OUT: -1,
};

export async function clientTrustBalance(
  tx: TenantTx,
  clientId: string,
  accountId?: string
): Promise<number> {
  const rows = accountId
    ? await tx.$queryRaw<{ balance: bigint }[]>`
        SELECT COALESCE(SUM("direction" * "amountToea"), 0)::bigint AS balance
        FROM "TrustLedgerEntry"
        WHERE "clientId" = ${clientId}::uuid
          AND "trustAccountId" = ${accountId}::uuid
          AND "status" = 'POSTED'
      `
    : await tx.$queryRaw<{ balance: bigint }[]>`
        SELECT COALESCE(SUM("direction" * "amountToea"), 0)::bigint AS balance
        FROM "TrustLedgerEntry"
        WHERE "clientId" = ${clientId}::uuid AND "status" = 'POSTED'
      `;
  return Number(rows[0]?.balance ?? 0);
}

export async function accountLedgerBalance(tx: TenantTx, accountId: string): Promise<number> {
  const account = await tx.trustAccount.findFirst({ where: { id: accountId } });
  if (!account) throw notFound("Trust account not found");
  const rows = await tx.$queryRaw<{ balance: bigint }[]>`
    SELECT COALESCE(SUM("direction" * "amountToea"), 0)::bigint AS balance
    FROM "TrustLedgerEntry"
    WHERE "trustAccountId" = ${accountId}::uuid AND "status" = 'POSTED'
  `;
  return account.openingBalanceToea + Number(rows[0]?.balance ?? 0);
}

export interface TrustEntryInput {
  trustAccountId: string;
  clientId: string;
  matterId?: string | null;
  type: TrustEntryType;
  amountToea: number;
  reference?: string;
  description: string;
  createdBy: string | null;
}

export async function createTrustEntry(tx: TenantTx, tenantId: string, input: TrustEntryInput) {
  if (!Number.isInteger(input.amountToea) || input.amountToea <= 0) {
    throw badRequest("Trust amount must be a positive integer number of toea");
  }
  const direction = DIRECTION[input.type];
  if (direction === undefined) throw badRequest("Unsupported trust entry type");
  const account = await tx.trustAccount.findFirst({ where: { id: input.trustAccountId, active: true } });
  if (!account) throw notFound("Trust account not found");
  const client = await tx.client.findFirst({ where: { id: input.clientId } });
  if (!client) throw notFound("Client not found");

  if (direction < 0) {
    const balance = await clientTrustBalance(tx, input.clientId, input.trustAccountId);
    if (balance < input.amountToea) {
      throw badRequest("Insufficient client trust balance");
    }
  }

  return tx.trustLedgerEntry.create({
    data: {
      tenantId,
      trustAccountId: input.trustAccountId,
      clientId: input.clientId,
      matterId: input.matterId ?? null,
      type: input.type,
      amountToea: input.amountToea,
      direction,
      status: "PENDING",
      reference: input.reference ?? null,
      description: input.description,
      createdBy: input.createdBy,
    },
  });
}

export async function createTransfer(
  tx: TenantTx,
  tenantId: string,
  input: {
    trustAccountId: string;
    fromClientId: string;
    toClientId: string;
    amountToea: number;
    description: string;
    createdBy: string | null;
  }
) {
  if (input.fromClientId === input.toClientId) throw badRequest("Choose two different clients");
  const balance = await clientTrustBalance(tx, input.fromClientId, input.trustAccountId);
  if (balance < input.amountToea) throw badRequest("Insufficient client trust balance");
  const reference = `TRANSFER:${randomUUID()}`;
  const out = await createTrustEntry(tx, tenantId, {
    trustAccountId: input.trustAccountId,
    clientId: input.fromClientId,
    type: "TRANSFER_OUT",
    amountToea: input.amountToea,
    reference,
    description: `Transfer to client ${input.toClientId}: ${input.description}`,
    createdBy: input.createdBy,
  });
  const inn = await createTrustEntry(tx, tenantId, {
    trustAccountId: input.trustAccountId,
    clientId: input.toClientId,
    type: "TRANSFER_IN",
    amountToea: input.amountToea,
    reference,
    description: `Transfer from client ${input.fromClientId}: ${input.description}`,
    createdBy: input.createdBy,
  });
  return { out, in: inn, reference };
}

async function postEntry(
  tx: TenantTx,
  entryId: string,
  approverId: string,
  postFn: (entry: { id: string; clientId: string; direction: number; amountToea: number; trustAccountId: string; reference: string | null; type: string; description: string }) => Promise<void>
) {
  const entry = await tx.trustLedgerEntry.findFirst({ where: { id: entryId } });
  if (!entry) throw notFound("Trust entry not found");
  if (entry.status !== "PENDING") throw badRequest("Only a pending entry can be approved");
  if (entry.createdBy && entry.createdBy === approverId) {
    throw forbidden("The creator of a trust entry cannot approve it (maker-checker)");
  }
  const balance = await clientTrustBalance(tx, entry.clientId, entry.trustAccountId);
  const after = balance + entry.direction * entry.amountToea;
  if (after < 0) throw badRequest("Approval would make the client trust balance negative");
  await tx.trustLedgerEntry.update({
    where: { id: entry.id },
    data: {
      status: "POSTED",
      approvedBy: approverId,
      approvedAt: new Date(),
      postedAt: new Date(),
      balanceAfterToea: after,
    },
  });
  await postFn(entry);
  return { ...entry, status: "POSTED" as const, balanceAfterToea: after };
}

/** Posts a trust entry. A transfer pair is posted atomically. */
export async function approveTrustEntry(tx: TenantTx, tenantId: string, entryId: string, approverId: string) {
  const entry = await tx.trustLedgerEntry.findFirst({ where: { id: entryId } });
  if (!entry) throw notFound("Trust entry not found");

  const created: string[] = [];
  let payment = null as Awaited<ReturnType<typeof recordPayment>> | null;

  const postSide = async (id: string) => {
    const posted = await postEntry(tx, id, approverId, async (row) => {
      if (row.reference?.startsWith("INVOICE:") && row.type === "WITHDRAWAL") {
        const invoiceId = row.reference.slice("INVOICE:".length);
        payment = await recordPayment(tx, tenantId, {
          clientId: row.clientId,
          amountToea: row.amountToea,
          method: "TRUST_TRANSFER",
          source: "TRUST",
          reference: row.reference,
          notes: row.description,
          allocations: [{ invoiceId, amountToea: row.amountToea }],
          createdBy: approverId,
        });
      }
    });
    created.push(posted.id);
    return posted;
  };

  if (entry.reference?.startsWith("TRANSFER:")) {
    const pair = await tx.trustLedgerEntry.findMany({
      where: { reference: entry.reference, status: "PENDING" },
      orderBy: { direction: "asc" },
    });
    for (const side of pair) {
      if (side.createdBy && side.createdBy === approverId) {
        throw forbidden("The creator of a trust transfer cannot approve it (maker-checker)");
      }
      const balance = await clientTrustBalance(tx, side.clientId, side.trustAccountId);
      const after = balance + side.direction * side.amountToea;
      if (after < 0) throw badRequest("Transfer would make a client trust balance negative");
      await tx.trustLedgerEntry.update({
        where: { id: side.id },
        data: {
          status: "POSTED",
          approvedBy: approverId,
          approvedAt: new Date(),
          postedAt: new Date(),
          balanceAfterToea: after,
        },
      });
      created.push(side.id);
    }
    return { entries: created, payment };
  }

  await postSide(entryId);
  return { entries: created, payment };
}

export async function rejectTrustEntry(tx: TenantTx, entryId: string, approverId: string, reason: string) {
  const entry = await tx.trustLedgerEntry.findFirst({ where: { id: entryId } });
  if (!entry) throw notFound("Trust entry not found");
  if (entry.status !== "PENDING") throw badRequest("Only a pending entry can be rejected");
  if (entry.createdBy && entry.createdBy === approverId) {
    throw forbidden("The creator of a trust entry cannot reject it");
  }
  return tx.trustLedgerEntry.update({
    where: { id: entry.id },
    data: { status: "REJECTED", approvedBy: approverId, approvedAt: new Date(), description: `${entry.description}\nRejected: ${reason}` },
  });
}

export async function reverseTrustEntry(
  tx: TenantTx,
  tenantId: string,
  entryId: string,
  userId: string,
  reason: string
) {
  const original = await tx.trustLedgerEntry.findFirst({ where: { id: entryId } });
  if (!original) throw notFound("Trust entry not found");
  if (original.status !== "POSTED") throw badRequest("Only a posted entry can be reversed");
  const existing = await tx.trustLedgerEntry.findFirst({
    where: { reversesEntryId: original.id, status: { in: ["PENDING", "POSTED"] } },
  });
  if (existing) throw badRequest("Entry has already been reversed");
  if (original.direction > 0) {
    const balance = await clientTrustBalance(tx, original.clientId, original.trustAccountId);
    if (balance < original.amountToea) throw badRequest("Reversal would make the client trust balance negative");
  }
  return tx.trustLedgerEntry.create({
    data: {
      tenantId,
      trustAccountId: original.trustAccountId,
      clientId: original.clientId,
      matterId: original.matterId,
      type: "REVERSAL",
      amountToea: original.amountToea,
      direction: -original.direction,
      status: "PENDING",
      reference: `REVERSAL:${original.id}`,
      description: `Reversal of ${original.id}: ${reason}`,
      createdBy: userId,
      reversesEntryId: original.id,
    },
  });
}

export async function trustSummary(tx: TenantTx) {
  const rows = await tx.$queryRaw<{ clientId: string; balance: bigint }[]>`
    SELECT "clientId", COALESCE(SUM("direction" * "amountToea"), 0)::bigint AS balance
    FROM "TrustLedgerEntry"
    WHERE "status" = 'POSTED'
    GROUP BY "clientId"
  `;
  const clients = await tx.client.findMany({ where: { id: { in: rows.map((r) => r.clientId) } }, select: { id: true, name: true } });
  const names = new Map(clients.map((c) => [c.id, c.name]));
  const balances = rows.map((r) => ({
    clientId: r.clientId,
    clientName: names.get(r.clientId) ?? "",
    balanceToea: Number(r.balance),
  }));
  const totalToea = balances.reduce((sum, b) => sum + b.balanceToea, 0);
  return { balances, totalToea };
}

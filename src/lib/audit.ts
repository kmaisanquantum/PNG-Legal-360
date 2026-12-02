import type { Prisma, TenantTx } from "./tenant-db";

export interface AuditInput {
  tenantId: string;
  actorId?: string | null;
  action: string;
  entity: string;
  entityId?: string | null;
  detail?: Record<string, unknown>;
  ip?: string | null;
}

/** Every mutation writes one append-only audit entry inside the tenant scope. */
export async function writeAudit(tx: TenantTx, input: AuditInput) {
  return tx.auditLog.create({
    data: {
      tenantId: input.tenantId,
      actorId: input.actorId ?? null,
      action: input.action,
      entity: input.entity,
      entityId: input.entityId ?? null,
      detail: (input.detail ?? {}) as Prisma.InputJsonValue,
      ip: input.ip ?? null,
    },
  });
}

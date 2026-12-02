import { Prisma, PrismaClient } from "@prisma/client";

export const prisma = new PrismaClient(); // DATABASE_URL must use app_user

export type TenantTx = Prisma.TransactionClient;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Run work inside a transaction scoped to one tenant. RLS enforces isolation. */
export async function withTenant<T>(
  tenantId: string,
  fn: (tx: TenantTx) => Promise<T>
): Promise<T> {
  if (!UUID.test(tenantId)) throw new Error("Invalid tenant id");
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
    return fn(tx);
  });
}

export { Prisma };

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

export type LookupSetting =
  | "app.api_key_hash"
  | "app.payment_reference"
  | "app.signature_request_id"
  | "app.impersonation_id";

/** Look up one unguessable row before its tenant is known. SELECT-only policy. */
export async function withLookup<T>(
  setting: LookupSetting,
  value: string,
  fn: (tx: TenantTx) => Promise<T>
): Promise<T> {
  if (!value || value.length > 500) throw new Error("Invalid lookup value");
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config(${setting}, ${value}, true)`;
    return fn(tx);
  });
}

/** Resolve a user's own memberships before a tenant is known. */
export async function withUser<T>(
  userId: string,
  fn: (tx: TenantTx) => Promise<T>
): Promise<T> {
  if (!UUID.test(userId)) throw new Error("Invalid user id");
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.user_id', ${userId}, true)`;
    return fn(tx);
  });
}

export { Prisma };

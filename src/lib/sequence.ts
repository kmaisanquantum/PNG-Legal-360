import type { TenantTx } from "./tenant-db";

/** Atomic per-tenant counter. RLS scopes the row to the current tenant. */
export async function nextSequence(tx: TenantTx, tenantId: string, key: string): Promise<number> {
  const rows = await tx.$queryRaw<{ value: number }[]>`
    INSERT INTO "Sequence" ("tenantId", key, value, "updatedAt")
    VALUES (${tenantId}::uuid, ${key}, 1, now())
    ON CONFLICT ("tenantId", key)
    DO UPDATE SET value = "Sequence".value + 1, "updatedAt" = now()
    RETURNING value
  `;
  return Number(rows[0]?.value ?? 1);
}

export function formatNumber(template: string, seq: number, date = new Date()): string {
  return template
    .replace(/\{SEQ(?::(\d+))?\}/g, (_m, width?: string) =>
      String(seq).padStart(width ? Number(width) : 1, "0")
    )
    .replace(/\{YYYY\}/g, String(date.getUTCFullYear()))
    .replace(/\{MM\}/g, String(date.getUTCMonth() + 1).padStart(2, "0"))
    .replace(/\{DD\}/g, String(date.getUTCDate()).padStart(2, "0"));
}

export function settingsOf(settings: unknown): Record<string, any> {
  return settings && typeof settings === "object" ? (settings as Record<string, any>) : {};
}

export function referenceFormat(settings: unknown): string {
  return settingsOf(settings).matterReferenceFormat ?? "MAT-{YYYY}-{SEQ:4}";
}

export function invoiceFormat(settings: unknown): string {
  return settingsOf(settings).invoiceNumberFormat ?? "INV-{YYYY}-{SEQ:5}";
}

export function gstRateBps(settings: unknown): number {
  const raw = settingsOf(settings).gstRateBps;
  return Number.isInteger(raw) ? raw : 1000;
}

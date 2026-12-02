import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { requireAuth } from "../lib/auth";
import { writeAudit } from "../lib/audit";
import type { TenantTx } from "../lib/tenant-db";
import { parse } from "../lib/validation";
import type { NotificationType, Prisma } from "@prisma/client";

export function auth(request: FastifyRequest) {
  return requireAuth(request);
}

export const listQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
  q: z.string().trim().max(200).optional(),
});

export type ListQuery = z.infer<typeof listQuery>;

export function paging(query: unknown): ListQuery {
  return parse(listQuery, query);
}

export function skipTake(q: ListQuery) {
  return { skip: (q.page - 1) * q.pageSize, take: q.pageSize };
}

export async function audit(
  tx: TenantTx,
  request: FastifyRequest,
  action: string,
  entity: string,
  entityId: string | null,
  detail: Record<string, unknown> = {}
) {
  const ctx = auth(request);
  return writeAudit(tx, {
    tenantId: ctx.tenantId,
    actorId: ctx.userId,
    action,
    entity,
    entityId,
    detail,
    ip: request.ip,
  });
}

export function serializeAudit<T extends { id: bigint }>(row: T) {
  return { ...row, id: row.id.toString() };
}

export async function notify(
  tx: TenantTx,
  input: {
    tenantId: string;
    userId: string;
    type?: NotificationType;
    title: string;
    body?: string;
    link?: string;
  }
) {
  return tx.notification.create({
    data: {
      tenantId: input.tenantId,
      userId: input.userId,
      type: input.type ?? "INFO",
      title: input.title,
      body: input.body ?? null,
      link: input.link ?? null,
    },
  });
}

export function csv(rows: Record<string, unknown>[]): string {
  if (rows.length === 0) return "";
  const headers = Object.keys(rows[0]);
  const escape = (v: unknown) => {
    const s = v === null || v === undefined ? "" : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [headers.join(","), ...rows.map((r) => headers.map((h) => escape(r[h])).join(","))].join("\n");
}

export function iso(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null;
}

export function dateOnly(value: Date | null | undefined): string | null {
  return value ? value.toISOString().slice(0, 10) : null;
}

export function toJson(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value ?? {})) as Prisma.InputJsonValue;
}

export function monthBounds(date = new Date()) {
  const start = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
  const end = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
  return { start, end };
}

export function dayBounds(date = new Date()) {
  const start = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  return { start, end };
}

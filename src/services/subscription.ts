import type { TenantTx } from "../lib/tenant-db";
import { badRequest } from "../lib/errors";

export interface PlanDefinition {
  code: string;
  name: string;
  priceToea: number;
  limits: { users: number; matters: number; storageMb: number; aiRequests: number };
  features: string[];
}

export const DEFAULT_PLANS: PlanDefinition[] = [
  {
    code: "STARTER",
    name: "Starter",
    priceToea: 50000,
    limits: { users: 3, matters: 50, storageMb: 1024, aiRequests: 50 },
    features: ["clients", "matters", "billing", "trust", "portal"],
  },
  {
    code: "PROFESSIONAL",
    name: "Professional",
    priceToea: 150000,
    limits: { users: 15, matters: 500, storageMb: 10240, aiRequests: 500 },
    features: ["clients", "matters", "billing", "trust", "portal", "documents", "ai", "workflows"],
  },
  {
    code: "ENTERPRISE",
    name: "Enterprise",
    priceToea: 400000,
    limits: { users: 100, matters: 5000, storageMb: 102400, aiRequests: 5000 },
    features: ["clients", "matters", "billing", "trust", "portal", "documents", "ai", "workflows", "integrations"],
  },
];

export async function ensureDefaultPlans(): Promise<void> {
  const { prisma } = await import("../lib/tenant-db");
  for (const plan of DEFAULT_PLANS) {
    await prisma.subscriptionPlan.upsert({
      where: { code: plan.code },
      create: {
        code: plan.code,
        name: plan.name,
        priceToea: plan.priceToea,
        limits: plan.limits,
        features: plan.features,
      },
      update: { name: plan.name, priceToea: plan.priceToea, limits: plan.limits, features: plan.features },
    });
  }
}

export async function usageFor(tx: TenantTx, tenantId: string) {
  const monthStart = new Date();
  monthStart.setUTCDate(1);
  monthStart.setUTCHours(0, 0, 0, 0);
  const [users, matters, files, documents, aiRequests] = await Promise.all([
    tx.membership.count({ where: { active: true } }),
    tx.matter.count({ where: { status: { not: "ARCHIVED" } } }),
    tx.caseFile.aggregate({ _sum: { sizeBytes: true } }),
    tx.document.aggregate({ _sum: { sizeBytes: true } }),
    tx.aiInteraction.count({ where: { createdAt: { gte: monthStart } } }),
  ]);
  const storageMb = Math.ceil(((files._sum.sizeBytes ?? 0) + (documents._sum.sizeBytes ?? 0)) / (1024 * 1024));
  return {
    tenantId,
    users,
    matters,
    storageMb,
    aiRequests,
    measuredAt: new Date().toISOString(),
  };
}

export function planLimit(plan: { limits: unknown }, key: keyof PlanDefinition["limits"]): number | undefined {
  const limits = (plan.limits ?? {}) as Record<string, number>;
  const value = limits[key];
  return typeof value === "number" ? value : undefined;
}

export async function enforcePlanLimits(
  tx: TenantTx,
  tenantId: string,
  plan: { limits: unknown }
): Promise<void> {
  const usage = await usageFor(tx, tenantId);
  const checks: [keyof PlanDefinition["limits"], number][] = [
    ["users", usage.users],
    ["matters", usage.matters],
    ["storageMb", usage.storageMb],
    ["aiRequests", usage.aiRequests],
  ];
  for (const [key, current] of checks) {
    const limit = planLimit(plan, key);
    if (limit !== undefined && current > limit) {
      throw badRequest(`Current usage of ${key} (${current}) exceeds the new plan limit (${limit})`);
    }
  }
}

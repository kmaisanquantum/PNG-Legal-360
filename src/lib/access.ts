import type { Matter, MatterAccessLevel, UsageMetric } from "@prisma/client";
import type { TenantTx } from "./tenant-db";
import type { AuthContext } from "./auth";
import { forbidden, notFound } from "./errors";

const LEVELS: Record<MatterAccessLevel, number> = { VIEW: 1, EDIT: 2, MANAGE: 3 };

export function isPrivileged(auth: AuthContext): boolean {
  return auth.role === "ADMIN" || auth.role === "PARTNER" || auth.role === "FINANCE";
}

/** Returns null when the role can see every matter. */
export async function visibleMatterIds(tx: TenantTx, auth: AuthContext): Promise<string[] | null> {
  if (auth.isApiKey) return null;

  const walled = auth.userId
    ? await tx.matterEthicalWall.findMany({
        where: { userId: auth.userId },
        select: { matterId: true },
      })
    : [];
  const blocked = new Set(walled.map((w) => w.matterId));

  if (auth.role === "ADMIN" || auth.role === "PARTNER" || auth.role === "FINANCE") {
    if (blocked.size === 0) return null;
    const matters = await tx.matter.findMany({ select: { id: true } });
    return matters.map((m) => m.id).filter((id) => !blocked.has(id));
  }

  if (auth.role === "CLIENT") {
    const link = auth.userId
      ? await tx.clientPortalLink.findFirst({
          where: { userId: auth.userId, active: true },
        })
      : null;
    if (!link) return [];
    const matters = await tx.matter.findMany({
      where: { clientId: link.clientId },
      select: { id: true },
    });
    return matters.map((m) => m.id).filter((id) => !blocked.has(id));
  }

  const [assigned, explicit] = await Promise.all([
    tx.matterLawyer.findMany({ where: { userId: auth.userId! }, select: { matterId: true } }),
    tx.matterAccess.findMany({ where: { userId: auth.userId! }, select: { matterId: true } }),
  ]);
  const ids = new Set<string>();
  for (const row of assigned) ids.add(row.matterId);
  for (const row of explicit) ids.add(row.matterId);
  return [...ids].filter((id) => !blocked.has(id));
}

export async function matterWhere(auth: AuthContext, tx: TenantTx) {
  const ids = await visibleMatterIds(tx, auth);
  return ids === null ? {} : { id: { in: ids } };
}

/** Loads a matter and enforces tenant + matter-level access. */
export async function getMatterOrThrow(
  tx: TenantTx,
  auth: AuthContext,
  matterId: string,
  level: MatterAccessLevel = "VIEW"
): Promise<Matter> {
  const matter = await tx.matter.findFirst({ where: { id: matterId } });
  if (!matter) throw notFound("Matter not found");

  if (auth.isApiKey) return matter;

  if (auth.userId) {
    const wall = await tx.matterEthicalWall.findFirst({
      where: { matterId: matter.id, userId: auth.userId },
      select: { id: true },
    });
    if (wall) throw forbidden("Ethical wall: access to this matter is blocked");
  }

  if (auth.role === "CLIENT") {
    const link = auth.userId
      ? await tx.clientPortalLink.findFirst({ where: { userId: auth.userId, active: true } })
      : null;
    if (!link || link.clientId !== matter.clientId) throw forbidden("No access to this matter");
    return matter;
  }

  if (auth.role === "ADMIN" || auth.role === "PARTNER") return matter;
  // Finance needs matter access for billing and trust work. Matter edits are
  // separately gated by the matter:write permission, which finance does not have.
  if (auth.role === "FINANCE") return matter;

  if (matter.responsibleLawyerId === auth.userId) return matter;

  const [assignment, access] = await Promise.all([
    tx.matterLawyer.findFirst({ where: { matterId, userId: auth.userId! } }),
    tx.matterAccess.findFirst({ where: { matterId, userId: auth.userId! } }),
  ]);

  const granted = Math.max(
    assignment ? LEVELS.EDIT : 0,
    access ? LEVELS[access.accessLevel] : 0
  );
  if (granted < LEVELS[level]) throw forbidden("No access to this matter");
  return matter;
}

export async function assertWithinLimit(
  tx: TenantTx,
  tenantId: string,
  metric: UsageMetric,
  additional = 1
): Promise<void> {
  const subscription = await tx.subscription.findFirst({
    where: { tenantId },
    include: { plan: true },
    orderBy: { createdAt: "desc" },
  });
  if (!subscription) return; // no subscription configured: do not block legacy tenants

  if (subscription.status === "SUSPENDED" || subscription.status === "CANCELLED") {
    throw forbidden("Subscription is not active");
  }
  if (
    subscription.status === "TRIAL" &&
    subscription.trialEndsAt &&
    subscription.trialEndsAt < new Date()
  ) {
    throw forbidden("Trial has expired. Choose a plan to continue.");
  }

  const limits = (subscription.plan.limits ?? {}) as Record<string, number>;
  const key =
    metric === "USERS"
      ? "users"
      : metric === "MATTERS"
        ? "matters"
        : metric === "STORAGE_MB"
          ? "storageMb"
          : "aiRequests";
  const limit = limits[key];
  if (limit === undefined || limit === null) return;

  let current = 0;
  if (metric === "USERS") {
    current = await tx.membership.count({ where: { active: true } });
  } else if (metric === "MATTERS") {
    current = await tx.matter.count({ where: { status: { not: "ARCHIVED" } } });
  } else if (metric === "AI_REQUESTS") {
    const since = new Date();
    since.setUTCDate(1);
    since.setUTCHours(0, 0, 0, 0);
    current = await tx.aiInteraction.count({ where: { createdAt: { gte: since } } });
  } else {
    const [files, docs] = await Promise.all([
      tx.caseFile.aggregate({ _sum: { sizeBytes: true } }),
      tx.document.aggregate({ _sum: { sizeBytes: true } }),
    ]);
    current = Math.ceil(((files._sum.sizeBytes ?? 0) + (docs._sum.sizeBytes ?? 0)) / (1024 * 1024));
  }

  if (current + additional > limit) {
    throw forbidden(`Plan limit reached for ${metric.toLowerCase()} (${current}/${limit})`);
  }
}

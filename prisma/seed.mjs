import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const DEMO_SLUG = "demo-law-firm";
const DEMO_EMAIL = "demo@deepslegal.pg";

async function main() {
  let tenant = await prisma.tenant.findUnique({ where: { slug: DEMO_SLUG } });
  if (!tenant) {
    tenant = await prisma.tenant.create({
      data: {
        name: "Demo Law Firm",
        slug: DEMO_SLUG,
        plan: "PROFESSIONAL",
        settings: { gstRate: 0.1, dateFormat: "DD/MM/YYYY", trustLedger: "append-only" },
      },
    });
    console.log(`[seed] created tenant ${tenant.id}`);
  }

  let user = await prisma.user.findUnique({ where: { email: DEMO_EMAIL } });
  if (!user) {
    user = await prisma.user.create({
      data: { email: DEMO_EMAIL, name: "Demo Partner", passwordHash: "!disabled" },
    });
    console.log(`[seed] created user ${user.id}`);
  }

  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenant.id}, true)`;
    const membership = await tx.membership.findFirst({
      where: { tenantId: tenant.id, userId: user.id },
    });
    if (!membership) {
      await tx.membership.create({
        data: { tenantId: tenant.id, userId: user.id, role: "PARTNER" },
      });
    }
    if ((await tx.auditLog.count()) === 0) {
      await tx.auditLog.create({
        data: {
          tenantId: tenant.id,
          actorId: user.id,
          action: "TENANT_CREATED",
          entity: "Tenant",
          entityId: tenant.id,
          detail: { source: "seed" },
        },
      });
      await tx.auditLog.create({
        data: {
          tenantId: tenant.id,
          actorId: user.id,
          action: "MATTER_OPENED",
          entity: "Matter",
          entityId: "DEMO-001",
          detail: { title: "Demo conveyancing matter" },
        },
      });
    }
  });

  console.log(`[seed] demo data ready for tenant ${tenant.id}`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());

import { describe, it, expect, beforeAll } from "vitest";
import { prisma, withTenant } from "../src/lib/tenant-db";
import { buildServer } from "../src/server";
import { randomUUID } from "crypto";

const ADMIN_TOKEN = process.env.ADMIN_TOKEN ?? "test-admin-token";

const A = randomUUID(), B = randomUUID();
const uA = randomUUID(), uB = randomUUID();

beforeAll(async () => {
  // Seed via a tenant-less admin path: Tenant and User tables have no RLS.
  await prisma.tenant.createMany({ data: [
    { id: A, name: "Firm A", slug: `a-${A}` }, { id: B, name: "Firm B", slug: `b-${B}` } ] });
  await prisma.user.createMany({ data: [
    { id: uA, email: `${uA}@a.pg`, name: "A", passwordHash: "x" },
    { id: uB, email: `${uB}@b.pg`, name: "B", passwordHash: "x" } ] });
  await withTenant(A, (tx) => tx.membership.create({ data: { tenantId: A, userId: uA, role: "PARTNER" } }));
  await withTenant(B, (tx) => tx.membership.create({ data: { tenantId: B, userId: uB, role: "LAWYER" } }));
});

describe("tenant isolation (RLS)", () => {
  it("tenant A sees only its own memberships", async () => {
    const rows = await withTenant(A, (tx) => tx.membership.findMany());
    expect(rows.every((r) => r.tenantId === A)).toBe(true);
    expect(rows.length).toBe(1);
  });
  it("no tenant context returns zero rows", async () => {
    expect(await prisma.membership.findMany()).toHaveLength(0);
  });
  it("cannot insert a row for another tenant", async () => {
    await expect(withTenant(A, (tx) =>
      tx.membership.create({ data: { tenantId: B, userId: uA, role: "ADMIN" } }))).rejects.toThrow();
  });
  it("cannot update or delete another tenant's rows", async () => {
    const u = await withTenant(A, (tx) => tx.membership.updateMany({ where: { tenantId: B }, data: { role: "ADMIN" } }));
    expect(u.count).toBe(0);
    const d = await withTenant(A, (tx) => tx.membership.deleteMany({ where: { tenantId: B } }));
    expect(d.count).toBe(0);
  });
  it("audit log is append-only", async () => {
    await withTenant(A, (tx) => tx.auditLog.create({ data: { tenantId: A, action: "TEST", entity: "x" } }));
    await expect(withTenant(A, (tx) => tx.$executeRaw`UPDATE "AuditLog" SET action='X'`)).rejects.toThrow();
    await expect(withTenant(A, (tx) => tx.$executeRaw`DELETE FROM "AuditLog"`)).rejects.toThrow();
  });
  it("rejects malformed tenant ids", async () => {
    await expect(withTenant("1'; DROP TABLE x;--", async () => 1)).rejects.toThrow();
  });
});

describe("audit logging on mutations", () => {
  const app = buildServer();

  it("POST /api/tenants writes a TENANT_CREATED audit entry", async () => {
    const slug = `audit-${randomUUID()}`.slice(0, 40);
    const res = await app.inject({
      method: "POST",
      url: "/api/tenants",
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      payload: { name: "Audit Firm", slug },
    });
    expect(res.statusCode).toBe(201);
    const { tenant } = res.json();

    const entries = await withTenant(tenant.id, (tx) =>
      tx.auditLog.findMany({ where: { action: "TENANT_CREATED" } })
    );
    expect(entries).toHaveLength(1);
    expect(entries[0].entity).toBe("Tenant");
    expect(entries[0].entityId).toBe(tenant.id);
  });

  it("POST /api/tenants/:id/members writes a MEMBER_ADDED audit entry", async () => {
    // Create a tenant and a user for the test.
    const tenant = await prisma.tenant.create({
      data: { name: "Member Audit", slug: `ma-${randomUUID()}`.slice(0, 40) },
    });
    const user = await prisma.user.create({
      data: { email: `${randomUUID()}@audit.pg`, name: "Audit User", passwordHash: "x" },
    });

    const res = await app.inject({
      method: "POST",
      url: `/api/tenants/${tenant.id}/members`,
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      payload: { userId: user.id, role: "LAWYER" },
    });
    expect(res.statusCode).toBe(201);

    const entries = await withTenant(tenant.id, (tx) =>
      tx.auditLog.findMany({ where: { action: "MEMBER_ADDED" } })
    );
    expect(entries.length).toBeGreaterThanOrEqual(1);
    const match = entries.find((e) => e.entity === "Membership");
    expect(match).toBeDefined();
  });

  it("POST /api/tenants without a token is rejected (401)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/tenants",
      payload: { name: "No Token", slug: `nt-${randomUUID()}`.slice(0, 40) },
    });
    expect(res.statusCode).toBe(401);
  });
});

describe("login / token gate", () => {
  const app = buildServer();
  const TOKEN = ADMIN_TOKEN;

  it("GET /api/tenants with a valid token succeeds (200)", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/tenants",
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toHaveProperty("tenants");
  });

  it("GET /api/tenants with an invalid token is rejected (401)", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/tenants",
      headers: { authorization: "Bearer wrong-token" },
    });
    expect(res.statusCode).toBe(401);
  });

  it("GET /api/tenants with no Authorization header is rejected (401)", async () => {
    const res = await app.inject({ method: "GET", url: "/api/tenants" });
    expect(res.statusCode).toBe(401);
  });

  it("GET /api/tenants with a malformed header (no Bearer prefix) is rejected (401)", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/tenants",
      headers: { authorization: TOKEN },
    });
    expect(res.statusCode).toBe(401);
  });

  it("GET /api/health is accessible without a token", async () => {
    const res = await app.inject({ method: "GET", url: "/api/health" });
    expect([200, 503]).toContain(res.statusCode);
  });
});

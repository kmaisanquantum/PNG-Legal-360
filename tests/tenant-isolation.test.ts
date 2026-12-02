import { describe, it, expect, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { buildServer } from "../src/server";
import { prisma, withTenant } from "../src/lib/tenant-db";
import { createClientRow, createFirm, inject } from "./helpers";

const app = buildServer();
afterAll(async () => {
  await app.close();
});

describe("RLS coverage", () => {
  it("every table with a tenantId has RLS enabled, forced and a policy", async () => {
    const rows = await prisma.$queryRaw<
      { relname: string; rls: boolean; force: boolean; policies: bigint }[]
    >`
      SELECT c.relname,
             c.relrowsecurity AS rls,
             c.relforcerowsecurity AS force,
             (SELECT count(*) FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname) AS policies
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'
        AND EXISTS (
          SELECT 1 FROM information_schema.columns col
          WHERE col.table_schema = 'public' AND col.table_name = c.relname AND col.column_name = 'tenantId'
        )
        AND c.relname <> 'Session'
    `;
    expect(rows.length).toBeGreaterThan(40);
    for (const row of rows) {
      expect(row.rls, `${row.relname} RLS`).toBe(true);
      expect(row.force, `${row.relname} FORCE RLS`).toBe(true);
      expect(Number(row.policies), `${row.relname} policy`).toBeGreaterThanOrEqual(1);
    }
  });
});

describe("tenant isolation across new tables", () => {
  it("separates clients and matters between firms", async () => {
    const a = await createFirm("PARTNER");
    const b = await createFirm("PARTNER");
    const clientA = await createClientRow(a.tenant.id, "Isolation Client A");
    const clientB = await createClientRow(b.tenant.id, "Isolation Client B");

    const listA = await inject(app, "GET", "/api/clients", a.token);
    expect(listA.statusCode).toBe(200);
    const ids = (listA.json().clients as { id: string }[]).map((c) => c.id);
    expect(ids).toContain(clientA.id);
    expect(ids).not.toContain(clientB.id);

    const crossRead = await inject(app, "GET", `/api/clients/${clientB.id}`, a.token);
    expect(crossRead.statusCode).toBe(404);

    const crossUpdate = await withTenant(a.tenant.id, (tx) =>
      tx.client.updateMany({ where: { id: clientB.id }, data: { name: "hijacked" } })
    );
    expect(crossUpdate.count).toBe(0);

    await expect(
      withTenant(a.tenant.id, (tx) =>
        tx.client.create({ data: { tenantId: b.tenant.id, type: "INDIVIDUAL", name: "Smuggled" } })
      )
    ).rejects.toThrow();
  });

  it("returns no rows without a tenant context", async () => {
    expect(await prisma.client.findMany()).toHaveLength(0);
    expect(await prisma.matter.findMany()).toHaveLength(0);
    expect(await prisma.invoice.findMany()).toHaveLength(0);
  });

  it("keeps the audit log append-only", async () => {
    const firm = await createFirm("ADMIN");
    await withTenant(firm.tenant.id, (tx) =>
      tx.auditLog.create({ data: { tenantId: firm.tenant.id, action: "TEST", entity: "x" } })
    );
    await expect(
      withTenant(firm.tenant.id, (tx) => tx.$executeRaw`UPDATE "AuditLog" SET action = 'X'`)
    ).rejects.toThrow();
    await expect(
      withTenant(firm.tenant.id, (tx) => tx.$executeRaw`DELETE FROM "AuditLog"`)
    ).rejects.toThrow();
  });

  it("rejects malformed tenant ids", async () => {
    await expect(withTenant(`1'; DROP TABLE x;--`, async () => 1)).rejects.toThrow();
  });

  it("does not let one firm read another firm's matter by id", async () => {
    const a = await createFirm("PARTNER");
    const b = await createFirm("PARTNER");
    const clientB = await createClientRow(b.tenant.id, "Matter Client B");
    const matterB = await withTenant(b.tenant.id, (tx) =>
      tx.matter.create({
        data: { tenantId: b.tenant.id, clientId: clientB.id, reference: `MAT-${randomUUID().slice(0, 8)}`, title: "Secret", status: "OPEN" },
      })
    );
    const res = await inject(app, "GET", `/api/matters/${matterB.id}`, a.token);
    expect(res.statusCode).toBe(404);
  });
});

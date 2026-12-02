import { describe, it, expect, afterAll } from "vitest";
import { buildServer } from "../src/server";
import { addUser, createFirm, inject } from "./helpers";

const app = buildServer();
afterAll(async () => {
  await app.close();
});

async function setup() {
  const firm = await createFirm("PARTNER");
  const lawyer = await addUser(firm.tenant.id, "LAWYER");
  const finance = await addUser(firm.tenant.id, "FINANCE");
  const partner2 = await addUser(firm.tenant.id, "PARTNER");
  const client = await inject(app, "POST", "/api/clients", firm.token, {
    type: "ORGANISATION",
    name: `Report Client ${Math.random().toString(36).slice(2)}`,
  });
  const matter = await inject(app, "POST", "/api/matters", firm.token, {
    clientId: client.json().client.id,
    title: "Report matter",
    status: "OPEN",
    responsibleLawyerId: lawyer.user.id,
  });
  const matterId = matter.json().matter.id;
  const time = await inject(app, "POST", "/api/time-entries", lawyer.token, {
    matterId,
    date: new Date().toISOString(),
    minutes: 90,
    narrative: "Advice",
    rateToea: 60000,
  });
  await inject(app, "POST", `/api/time-entries/${time.json().timeEntry.id}/approve`, partner2.token, {});
  await inject(app, "POST", "/api/disbursements", finance.token, {
    matterId,
    date: new Date().toISOString(),
    description: "Filing fee",
    amountToea: 12345,
  });
  const invoiceRes = await inject(app, "POST", "/api/invoices", finance.token, { matterId });
  const invoice = invoiceRes.json().invoice;
  await inject(app, "POST", `/api/invoices/${invoice.id}/submit`, finance.token, {});
  await inject(app, "POST", `/api/invoices/${invoice.id}/approve`, partner2.token, {});
  await inject(app, "POST", `/api/invoices/${invoice.id}/issue`, partner2.token, {});
  await inject(app, "POST", "/api/payments", finance.token, {
    clientId: client.json().client.id,
    amountToea: 40000,
    method: "BANK_TRANSFER",
    allocations: [{ invoiceId: invoice.id, amountToea: 40000 }],
  });
  return { firm, lawyer, finance, partner2, clientId: client.json().client.id, matterId, invoiceId: invoice.id };
}

describe("report totals", () => {
  it("matches revenue, outstanding and profitability", async () => {
    const s = await setup();
    const revenue = await inject(app, "GET", "/api/reports/revenue", s.firm.token);
    expect(revenue.statusCode).toBe(200);
    const month = new Date().toISOString().slice(0, 7);
    const row = (revenue.json().rows as { month: string; invoicedToea: number; gstToea: number; receivedToea: number }[]).find(
      (r) => r.month === month
    );
    expect(row?.invoicedToea).toBe(112580);
    expect(row?.gstToea).toBe(10235);
    expect(row?.receivedToea).toBe(40000);

    const outstanding = await inject(app, "GET", "/api/reports/outstanding", s.firm.token);
    expect(outstanding.json().totalOutstandingToea).toBe(72580);

    const profitability = await inject(app, "GET", "/api/reports/client-profitability", s.firm.token);
    const client = (profitability.json().rows as { clientId: string; invoicedToea: number; paidToea: number; outstandingToea: number; disbursementsToea: number; timeValueToea: number }[]).find(
      (r) => r.clientId === s.clientId
    );
    expect(client?.invoicedToea).toBe(112580);
    expect(client?.paidToea).toBe(40000);
    expect(client?.outstandingToea).toBe(72580);
    expect(client?.disbursementsToea).toBe(12345);
    expect(client?.timeValueToea).toBe(90000);

    const workload = await inject(app, "GET", "/api/reports/workload", s.firm.token);
    const lawyer = (workload.json().rows as { userId: string; minutes: number; billableValueToea: number; openMatters: number }[]).find(
      (r) => r.userId === s.lawyer.user.id
    );
    expect(lawyer?.minutes).toBe(90);
    expect(lawyer?.billableValueToea).toBe(90000);
    expect(lawyer?.openMatters).toBe(1);

    const performance = await inject(app, "GET", "/api/reports/lawyer-performance", s.firm.token);
    const perf = (performance.json().rows as { userId: string; utilisationPct: number }[]).find(
      (r) => r.userId === s.lawyer.user.id
    );
    expect(perf?.utilisationPct).toBe(100);

    const csv = await inject(app, "GET", "/api/reports/revenue?format=csv", s.firm.token);
    expect(csv.headers["content-type"]).toContain("text/csv");
    expect(csv.body).toContain("invoicedToea");
  });

  it("keeps reports tenant scoped", async () => {
    await setup();
    const other = await createFirm("PARTNER");
    const revenue = await inject(app, "GET", "/api/reports/revenue", other.token);
    expect(revenue.json().rows).toHaveLength(0);
    const outstanding = await inject(app, "GET", "/api/reports/outstanding", other.token);
    expect(outstanding.json().totalOutstandingToea).toBe(0);
  });
});

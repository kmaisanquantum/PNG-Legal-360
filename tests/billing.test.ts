import { describe, it, expect, afterAll } from "vitest";
import { buildServer } from "../src/server";
import { addUser, createFirm, inject } from "./helpers";

const app = buildServer();
afterAll(async () => {
  await app.close();
});

async function setup(opts: { taxExempt?: boolean } = {}) {
  const firm = await createFirm("PARTNER");
  const lawyer = await addUser(firm.tenant.id, "LAWYER");
  const finance = await addUser(firm.tenant.id, "FINANCE");
  const partner2 = await addUser(firm.tenant.id, "PARTNER");

  const clientRes = await inject(app, "POST", "/api/clients", firm.token, {
    type: "ORGANISATION",
    name: `Billing Client ${Math.random().toString(36).slice(2)}`,
    taxExempt: opts.taxExempt ?? false,
  });
  expect(clientRes.statusCode).toBe(201);
  const clientId = clientRes.json().client.id;

  const matterRes = await inject(app, "POST", "/api/matters", firm.token, {
    clientId,
    title: "Billing matter",
    status: "OPEN",
    billingArrangement: "HOURLY",
    responsibleLawyerId: lawyer.user.id,
  });
  expect(matterRes.statusCode).toBe(201);
  const matterId = matterRes.json().matter.id;
  return { firm, lawyer, finance, partner2, clientId, matterId };
}

async function addTime(lawyerToken: string, matterId: string, minutes = 90, rateToea = 60000) {
  const res = await inject(app, "POST", "/api/time-entries", lawyerToken, {
    matterId,
    date: new Date().toISOString(),
    minutes,
    narrative: "Attendances and advice",
    rateToea,
  });
  expect(res.statusCode).toBe(201);
  return res.json().timeEntry;
}

async function approveTime(partnerToken: string, id: string) {
  const res = await inject(app, "POST", `/api/time-entries/${id}/approve`, partnerToken, {});
  expect(res.statusCode).toBe(200);
}

async function buildAndIssue(
  financeToken: string,
  partnerToken: string,
  matterId: string,
  dueDate?: string
) {
  const inv = await inject(app, "POST", "/api/invoices", financeToken, { matterId, dueDate });
  expect(inv.statusCode).toBe(201);
  const invoice = inv.json().invoice;
  expect((await inject(app, "POST", `/api/invoices/${invoice.id}/submit`, financeToken, {})).statusCode).toBe(200);
  expect((await inject(app, "POST", `/api/invoices/${invoice.id}/approve`, partnerToken, {})).statusCode).toBe(200);
  expect((await inject(app, "POST", `/api/invoices/${invoice.id}/issue`, partnerToken, {})).statusCode).toBe(200);
  return invoice;
}

describe("invoice totals, GST and rounding", () => {
  it("calculates per-line GST half-up and sums the invoice", async () => {
    const s = await setup();
    const time = await addTime(s.lawyer.token, s.matterId);
    await approveTime(s.partner2.token, time.id);
    const disb = await inject(app, "POST", "/api/disbursements", s.finance.token, {
      matterId: s.matterId,
      date: new Date().toISOString(),
      description: "Court filing fee",
      amountToea: 12345,
    });
    expect(disb.statusCode).toBe(201);

    const res = await inject(app, "POST", "/api/invoices", s.finance.token, { matterId: s.matterId });
    expect(res.statusCode).toBe(201);
    const invoice = res.json().invoice;
    expect(invoice.subtotalToea).toBe(102345);
    expect(invoice.gstToea).toBe(10235); // 9000 + round(1234.5) = 1235
    expect(invoice.totalToea).toBe(112580);
    expect(invoice.number).toMatch(/^INV-/);
    expect(invoice.status).toBe("DRAFT");
  });

  it("charges no GST for a tax-exempt client", async () => {
    const s = await setup({ taxExempt: true });
    const time = await addTime(s.lawyer.token, s.matterId);
    await approveTime(s.partner2.token, time.id);
    const res = await inject(app, "POST", "/api/invoices", s.finance.token, { matterId: s.matterId });
    expect(res.statusCode).toBe(201);
    expect(res.json().invoice.gstToea).toBe(0);
    expect(res.json().invoice.totalToea).toBe(90000);
  });
});

describe("invoice approval and numbering", () => {
  it("enforces maker-checker and keeps numbers unique", async () => {
    const s = await setup();
    const time = await addTime(s.lawyer.token, s.matterId);
    await approveTime(s.partner2.token, time.id);
    const created = await inject(app, "POST", "/api/invoices", s.firm.token, { matterId: s.matterId });
    expect(created.statusCode).toBe(201);
    const id = created.json().invoice.id;
    await inject(app, "POST", `/api/invoices/${id}/submit`, s.firm.token, {});
    const self = await inject(app, "POST", `/api/invoices/${id}/approve`, s.firm.token, {});
    expect(self.statusCode).toBe(403);
    expect(self.json().error).toContain("maker-checker");
    const other = await inject(app, "POST", `/api/invoices/${id}/approve`, s.partner2.token, {});
    expect(other.statusCode).toBe(200);

    const time2 = await addTime(s.lawyer.token, s.matterId, 30, 60000);
    await approveTime(s.partner2.token, time2.id);
    const second = await inject(app, "POST", "/api/invoices", s.finance.token, { matterId: s.matterId });
    expect(second.statusCode).toBe(201);
    expect(second.json().invoice.number).not.toBe(created.json().invoice.number);
  });
});

describe("payments, allocation, offsets and ageing", () => {
  it("allocates payments, rejects over-allocation and ages debt", async () => {
    const s = await setup();
    const time = await addTime(s.lawyer.token, s.matterId);
    await approveTime(s.partner2.token, time.id);
    const due = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
    const invoice = await buildAndIssue(s.finance.token, s.partner2.token, s.matterId, due);
    expect(invoice.totalToea).toBe(99000);

    const over = await inject(app, "POST", "/api/payments", s.finance.token, {
      clientId: s.clientId,
      amountToea: 200000,
      method: "BANK_TRANSFER",
      allocations: [{ invoiceId: invoice.id, amountToea: 200000 }],
    });
    expect(over.statusCode).toBe(400);

    const partial = await inject(app, "POST", "/api/payments", s.finance.token, {
      clientId: s.clientId,
      amountToea: 40000,
      method: "BANK_TRANSFER",
      allocations: [{ invoiceId: invoice.id, amountToea: 40000 }],
    });
    expect(partial.statusCode).toBe(201);

    const fetched = await inject(app, "GET", `/api/invoices/${invoice.id}`, s.finance.token);
    expect(fetched.json().invoice.amountPaidToea).toBe(40000);
    expect(fetched.json().invoice.status).toBe("PARTIALLY_PAID");
    expect(fetched.json().invoice.outstandingToea).toBe(59000);

    const ageing = await inject(app, "GET", "/api/debtors/ageing", s.finance.token);
    expect(ageing.statusCode).toBe(200);
    const row = (ageing.json().rows as { invoiceId: string; bucket: string; outstandingToea: number }[]).find(
      (r) => r.invoiceId === invoice.id
    );
    expect(row?.outstandingToea).toBe(59000);
    expect(row?.bucket).toBe("31-60");
  });

  it("offsets an invoice against a retainer", async () => {
    const s = await setup();
    const time = await addTime(s.lawyer.token, s.matterId);
    await approveTime(s.partner2.token, time.id);
    const invoice = await buildAndIssue(s.finance.token, s.partner2.token, s.matterId);
    const retainer = await inject(app, "POST", "/api/retainers", s.finance.token, {
      clientId: s.clientId,
      amountToea: 50000,
    });
    expect(retainer.statusCode).toBe(201);
    const retainerId = retainer.json().retainer.id;
    const apply = await inject(app, "POST", `/api/retainers/${retainerId}/apply`, s.finance.token, {
      invoiceId: invoice.id,
      amountToea: 50000,
    });
    expect(apply.statusCode).toBe(200);
    const fetched = await inject(app, "GET", `/api/invoices/${invoice.id}`, s.finance.token);
    expect(fetched.json().invoice.amountPaidToea).toBe(50000);
    const retainers = await inject(app, "GET", `/api/retainers?clientId=${s.clientId}`, s.finance.token);
    expect(retainers.json().retainers[0].balanceToea).toBe(0);
  });

  it("creates a credit note that reduces the outstanding balance", async () => {
    const s = await setup();
    const time = await addTime(s.lawyer.token, s.matterId);
    await approveTime(s.partner2.token, time.id);
    const invoice = await buildAndIssue(s.finance.token, s.partner2.token, s.matterId);
    const credit = await inject(app, "POST", `/api/invoices/${invoice.id}/credit-note`, s.partner2.token, {
      reason: "Fee reduction agreed",
    });
    expect(credit.statusCode).toBe(201);
    expect(credit.json().credit.totalToea).toBe(-99000);
    const fetched = await inject(app, "GET", `/api/invoices/${invoice.id}`, s.finance.token);
    expect(fetched.json().invoice.amountPaidToea).toBe(99000);
    expect(fetched.json().invoice.status).toBe("PAID");
  });
});

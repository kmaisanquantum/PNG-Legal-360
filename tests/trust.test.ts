import { describe, it, expect, afterAll } from "vitest";
import { buildServer } from "../src/server";
import { addUser, createFirm, inject } from "./helpers";
import { withTenant } from "../src/lib/tenant-db";

const app = buildServer();
afterAll(async () => {
  await app.close();
});

async function setupTrust() {
  const firm = await createFirm("PARTNER");
  const partner2 = await addUser(firm.tenant.id, "PARTNER");
  const finance = await addUser(firm.tenant.id, "FINANCE");
  const clientA = await inject(app, "POST", "/api/clients", firm.token, {
    type: "INDIVIDUAL",
    name: `Trust Client A ${Math.random().toString(36).slice(2)}`,
  });
  const clientB = await inject(app, "POST", "/api/clients", firm.token, {
    type: "INDIVIDUAL",
    name: `Trust Client B ${Math.random().toString(36).slice(2)}`,
  });
  const account = await inject(app, "POST", "/api/trust/accounts", firm.token, {
    name: `Trust Account ${Math.random().toString(36).slice(2)}`,
    bankName: "BSP",
    openingBalanceToea: 0,
  });
  expect(account.statusCode).toBe(201);
  return {
    firm,
    partner2,
    finance,
    clientAId: clientA.json().client.id,
    clientBId: clientB.json().client.id,
    accountId: account.json().account.id,
  };
}

async function deposit(token: string, accountId: string, clientId: string, amountToea: number) {
  return inject(app, "POST", "/api/trust/entries", token, {
    trustAccountId: accountId,
    clientId,
    type: "DEPOSIT",
    amountToea,
    description: "Client funds received",
  });
}

async function approve(token: string, id: string) {
  return inject(app, "POST", `/api/trust/entries/${id}/approve`, token, {});
}

describe("trust ledger invariants", () => {
  it("requires maker-checker approval before funds are posted", async () => {
    const s = await setupTrust();
    const created = await deposit(s.firm.token, s.accountId, s.clientAId, 100000);
    expect(created.statusCode).toBe(201);
    expect(created.json().entry.status).toBe("PENDING");

    const self = await approve(s.firm.token, created.json().entry.id);
    expect(self.statusCode).toBe(403);
    expect(self.json().error).toContain("maker-checker");

    const approved = await approve(s.partner2.token, created.json().entry.id);
    expect(approved.statusCode).toBe(200);

    const ledger = await inject(app, "GET", `/api/trust/clients/${s.clientAId}/ledger`, s.finance.token);
    expect(ledger.json().balanceToea).toBe(100000);
  });

  it("rejects withdrawals beyond the posted balance", async () => {
    const s = await setupTrust();
    const d = await deposit(s.firm.token, s.accountId, s.clientAId, 100000);
    await approve(s.partner2.token, d.json().entry.id);

    const tooMuch = await inject(app, "POST", "/api/trust/entries", s.finance.token, {
      trustAccountId: s.accountId,
      clientId: s.clientAId,
      type: "WITHDRAWAL",
      amountToea: 150000,
      description: "Too much",
    });
    expect(tooMuch.statusCode).toBe(400);
  });

  it("prevents a second pending withdrawal from making the balance negative", async () => {
    const s = await setupTrust();
    const d = await deposit(s.firm.token, s.accountId, s.clientAId, 100000);
    await approve(s.partner2.token, d.json().entry.id);

    const w1 = await inject(app, "POST", "/api/trust/entries", s.finance.token, {
      trustAccountId: s.accountId,
      clientId: s.clientAId,
      type: "WITHDRAWAL",
      amountToea: 70000,
      description: "First withdrawal",
    });
    const w2 = await inject(app, "POST", "/api/trust/entries", s.finance.token, {
      trustAccountId: s.accountId,
      clientId: s.clientAId,
      type: "WITHDRAWAL",
      amountToea: 70000,
      description: "Second withdrawal",
    });
    expect(w1.statusCode).toBe(201);
    expect(w2.statusCode).toBe(201);
    expect((await approve(s.partner2.token, w1.json().entry.id)).statusCode).toBe(200);
    const second = await approve(s.partner2.token, w2.json().entry.id);
    expect(second.statusCode).toBe(400);
    expect(second.json().error).toContain("negative");
  });

  it("corrects mistakes only with reversing entries", async () => {
    const s = await setupTrust();
    const d = await deposit(s.firm.token, s.accountId, s.clientAId, 50000);
    await approve(s.partner2.token, d.json().entry.id);

    const reversal = await inject(app, "POST", `/api/trust/entries/${d.json().entry.id}/reverse`, s.finance.token, {
      reason: "Deposit credited to wrong client",
    });
    expect(reversal.statusCode).toBe(201);
    expect(reversal.json().entry.reversesEntryId).toBe(d.json().entry.id);
    expect(reversal.json().entry.status).toBe("PENDING");
    expect((await approve(s.partner2.token, reversal.json().entry.id)).statusCode).toBe(200);

    const ledger = await inject(app, "GET", `/api/trust/clients/${s.clientAId}/ledger`, s.finance.token);
    expect(ledger.json().balanceToea).toBe(0);

    await expect(
      withTenant(s.firm.tenant.id, (tx) => tx.$executeRaw`UPDATE "TrustLedgerEntry" SET "amountToea" = 1`)
    ).rejects.toThrow();
  });

  it("transfers between clients atomically", async () => {
    const s = await setupTrust();
    const d = await deposit(s.firm.token, s.accountId, s.clientAId, 60000);
    await approve(s.partner2.token, d.json().entry.id);

    const transfer = await inject(app, "POST", "/api/trust/transfers", s.finance.token, {
      trustAccountId: s.accountId,
      fromClientId: s.clientAId,
      toClientId: s.clientBId,
      amountToea: 25000,
      description: "Fee transfer",
    });
    expect(transfer.statusCode).toBe(201);
    expect((await approve(s.partner2.token, transfer.json().out.id)).statusCode).toBe(200);

    const a = await inject(app, "GET", `/api/trust/clients/${s.clientAId}/ledger`, s.finance.token);
    const b = await inject(app, "GET", `/api/trust/clients/${s.clientBId}/ledger`, s.finance.token);
    expect(a.json().balanceToea).toBe(35000);
    expect(b.json().balanceToea).toBe(25000);
  });

  it("reconciles and signs off with a different user", async () => {
    const s = await setupTrust();
    const d = await deposit(s.firm.token, s.accountId, s.clientAId, 100000);
    await approve(s.partner2.token, d.json().entry.id);

    const rec = await inject(app, "POST", "/api/trust/reconciliations", s.firm.token, {
      trustAccountId: s.accountId,
      statementDate: new Date().toISOString(),
      statementBalanceToea: 100000,
    });
    expect(rec.statusCode).toBe(201);
    expect(rec.json().reconciliation.status).toBe("RECONCILED");

    const self = await inject(app, "POST", `/api/trust/reconciliations/${rec.json().reconciliation.id}/signoff`, s.firm.token, {});
    expect(self.statusCode).toBe(403);
    const signed = await inject(
      app,
      "POST",
      `/api/trust/reconciliations/${rec.json().reconciliation.id}/signoff`,
      s.partner2.token,
      {}
    );
    expect(signed.statusCode).toBe(200);
    expect(signed.json().reconciliation.status).toBe("SIGNED_OFF");
  });

  it("does not expose another firm's trust ledger", async () => {
    const a = await setupTrust();
    const b = await setupTrust();
    const d = await deposit(a.firm.token, a.accountId, a.clientAId, 10000);
    await approve(a.partner2.token, d.json().entry.id);
    const cross = await inject(app, "GET", `/api/trust/clients/${a.clientAId}/ledger`, b.firm.token);
    expect(cross.statusCode).toBe(404);
    const list = await inject(app, "GET", "/api/trust/entries", b.firm.token);
    expect(list.json().entries).toHaveLength(0);
  });
});

describe("trust payment of an invoice", () => {
  it("applies a posted trust withdrawal to an issued invoice", async () => {
    const s = await setupTrust();
    const lawyer = await addUser(s.firm.tenant.id, "LAWYER");
    const matter = await inject(app, "POST", "/api/matters", s.firm.token, {
      clientId: s.clientAId,
      title: "Trust paid matter",
      status: "OPEN",
      responsibleLawyerId: lawyer.user.id,
    });
    expect(matter.statusCode).toBe(201);
    const matterId = matter.json().matter.id;
    const time = await inject(app, "POST", "/api/time-entries", lawyer.token, {
      matterId,
      date: new Date().toISOString(),
      minutes: 90,
      narrative: "Advice",
      rateToea: 60000,
    });
    expect(time.statusCode).toBe(201);
    await inject(app, "POST", `/api/time-entries/${time.json().timeEntry.id}/approve`, s.partner2.token, {});

    const inv = await inject(app, "POST", "/api/invoices", s.finance.token, { matterId });
    expect(inv.statusCode).toBe(201);
    const invoiceId = inv.json().invoice.id;
    await inject(app, "POST", `/api/invoices/${invoiceId}/submit`, s.finance.token, {});
    await inject(app, "POST", `/api/invoices/${invoiceId}/approve`, s.partner2.token, {});
    await inject(app, "POST", `/api/invoices/${invoiceId}/issue`, s.partner2.token, {});

    const d = await deposit(s.firm.token, s.accountId, s.clientAId, 100000);
    await approve(s.partner2.token, d.json().entry.id);

    const offset = await inject(app, "POST", `/api/invoices/${invoiceId}/offset`, s.finance.token, {
      source: "TRUST",
      trustAccountId: s.accountId,
      amountToea: 99000,
    });
    expect(offset.statusCode).toBe(201);
    expect(offset.json().mode).toBe("PENDING_TRUST_APPROVAL");
    const entryId = offset.json().entry.id;

    expect((await approve(s.partner2.token, entryId)).statusCode).toBe(200);
    const fetched = await inject(app, "GET", `/api/invoices/${invoiceId}`, s.finance.token);
    expect(fetched.json().invoice.amountPaidToea).toBe(99000);
    expect(fetched.json().invoice.status).toBe("PAID");

    const ledger = await inject(app, "GET", `/api/trust/clients/${s.clientAId}/ledger`, s.finance.token);
    expect(ledger.json().balanceToea).toBe(1000);
  });
});

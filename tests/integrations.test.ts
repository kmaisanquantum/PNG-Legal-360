import { describe, it, expect, afterAll } from "vitest";
import { createHmac } from "node:crypto";
import { buildServer } from "../src/server";
import { config } from "../src/lib/config";
import { addUser, createFirm, inject, uploadFile } from "./helpers";

const app = buildServer();
afterAll(async () => {
  await app.close();
});

function sign(secret: string, payload: unknown) {
  return createHmac("sha256", secret).update(JSON.stringify(payload)).digest("hex");
}

async function setupIssuedInvoice() {
  const firm = await createFirm("PARTNER");
  const lawyer = await addUser(firm.tenant.id, "LAWYER");
  const finance = await addUser(firm.tenant.id, "FINANCE");
  const partner2 = await addUser(firm.tenant.id, "PARTNER");
  const client = await inject(app, "POST", "/api/clients", firm.token, {
    type: "ORGANISATION",
    name: `Integration Client ${Math.random().toString(36).slice(2)}`,
  });
  const matter = await inject(app, "POST", "/api/matters", firm.token, {
    clientId: client.json().client.id,
    title: "Integration matter",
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
  const invoiceRes = await inject(app, "POST", "/api/invoices", finance.token, { matterId });
  const invoiceId = invoiceRes.json().invoice.id;
  await inject(app, "POST", `/api/invoices/${invoiceId}/submit`, finance.token, {});
  await inject(app, "POST", `/api/invoices/${invoiceId}/approve`, partner2.token, {});
  await inject(app, "POST", `/api/invoices/${invoiceId}/issue`, partner2.token, {});
  return { firm, lawyer, finance, partner2, clientId: client.json().client.id, matterId, invoiceId };
}

describe("e-signature webhook", () => {
  it("rejects a bad signature and accepts a valid one", async () => {
    const s = await setupIssuedInvoice();
    const upload = await uploadFile(app, s.firm.token, `/api/matters/${s.matterId}/documents`, "deed.txt", Buffer.from("Deed"));
    const request = await inject(app, "POST", "/api/integrations/signatures/requests", s.firm.token, {
      documentId: upload.json().document.id,
      matterId: s.matterId,
      signers: [{ name: "Client", email: "client@example.pg" }],
    });
    expect(request.statusCode).toBe(201);
    const requestId = request.json().signature.id;

    const payload = { requestId, status: "SIGNED" };
    const bad = await app.inject({
      method: "POST",
      url: "/api/integrations/signatures/webhook",
      headers: { "x-esignature-signature": "bad" },
      payload,
    });
    expect(bad.statusCode).toBe(401);

    const good = await app.inject({
      method: "POST",
      url: "/api/integrations/signatures/webhook",
      headers: { "x-esignature-signature": sign(config.esignature.webhookSecret, payload) },
      payload,
    });
    expect(good.statusCode).toBe(200);
    expect(good.json().signature.status).toBe("SIGNED");
  });
});

describe("payment gateway webhook", () => {
  it("verifies the signature and settles the invoice once", async () => {
    const s = await setupIssuedInvoice();
    const checkout = await inject(app, "POST", "/api/integrations/payments/checkout", s.finance.token, {
      invoiceId: s.invoiceId,
    });
    expect(checkout.statusCode).toBe(201);
    const reference = checkout.json().reference;

    const payload = { reference, status: "SUCCEEDED", eventId: "evt-1" };
    const bad = await app.inject({
      method: "POST",
      url: "/api/integrations/payments/webhook",
      headers: { "x-payment-signature": "bad" },
      payload,
    });
    expect(bad.statusCode).toBe(401);

    const good = await app.inject({
      method: "POST",
      url: "/api/integrations/payments/webhook",
      headers: { "x-payment-signature": sign(config.payments.webhookSecret, payload) },
      payload,
    });
    expect(good.statusCode).toBe(200);
    expect(good.json().intent.status).toBe("SUCCEEDED");

    const invoice = await inject(app, "GET", `/api/invoices/${s.invoiceId}`, s.finance.token);
    expect(invoice.json().invoice.status).toBe("PAID");

    const repeat = await app.inject({
      method: "POST",
      url: "/api/integrations/payments/webhook",
      headers: { "x-payment-signature": sign(config.payments.webhookSecret, payload) },
      payload,
    });
    expect(repeat.statusCode).toBe(200);
    expect(repeat.json().alreadyProcessed).toBe(true);
  });
});

describe("public API keys and scopes", () => {
  it("enforces scopes and tenant isolation", async () => {
    const a = await setupIssuedInvoice();
    const b = await setupIssuedInvoice();
    const keyRes = await inject(app, "POST", "/api/api-keys", a.firm.token, {
      name: "Read matters",
      scopes: ["matters:read"],
    });
    expect(keyRes.statusCode).toBe(201);
    const key = keyRes.json().key as string;
    expect(key.startsWith("dl360_")).toBe(true);

    const matters = await app.inject({ method: "GET", url: "/api/v1/matters", headers: { authorization: `Bearer ${key}` } });
    expect(matters.statusCode).toBe(200);
    expect((matters.json().data as { id: string }[]).some((m) => m.id === a.matterId)).toBe(true);

    const clients = await app.inject({ method: "GET", url: "/api/v1/clients", headers: { authorization: `Bearer ${key}` } });
    expect(clients.statusCode).toBe(403);

    const invalid = await app.inject({ method: "GET", url: "/api/v1/matters", headers: { authorization: "Bearer dl360_invalid" } });
    expect(invalid.statusCode).toBe(401);

    const bKeyRes = await inject(app, "POST", "/api/api-keys", b.firm.token, { name: "B matters", scopes: ["matters:read"] });
    const bMatters = await app.inject({
      method: "GET",
      url: "/api/v1/matters",
      headers: { authorization: `Bearer ${bKeyRes.json().key}` },
    });
    expect((bMatters.json().data as { id: string }[]).some((m) => m.id === a.matterId)).toBe(false);
  });

  it("allows scoped time entry writes", async () => {
    const s = await setupIssuedInvoice();
    const keyRes = await inject(app, "POST", "/api/api-keys", s.firm.token, {
      name: "Time writer",
      scopes: ["time:write"],
    });
    const key = keyRes.json().key as string;
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/time-entries",
      headers: { authorization: `Bearer ${key}` },
      payload: { matterId: s.matterId, date: new Date().toISOString(), minutes: 30, narrative: "API attendance" },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().data.minutes).toBe(30);
  });
});

describe("accounting export and court stub", () => {
  it("exports a balanced ledger and queues court filings", async () => {
    const s = await setupIssuedInvoice();
    const csv = await inject(app, "GET", "/api/integrations/accounting/export?format=csv", s.finance.token);
    expect(csv.statusCode).toBe(200);
    expect(csv.headers["content-type"]).toContain("text/csv");

    const ledger = await inject(app, "GET", "/api/integrations/accounting/export?format=ledger", s.finance.token);
    expect(ledger.statusCode).toBe(200);
    const lines = ledger.json().lines as { debit: number; credit: number }[];
    const debit = lines.reduce((sum, l) => sum + l.debit, 0);
    const credit = lines.reduce((sum, l) => sum + l.credit, 0);
    expect(debit).toBe(credit);

    const filing = await inject(app, "POST", "/api/integrations/court/filings", s.firm.token, {
      matterId: s.matterId,
      title: "Statement of claim",
    });
    expect(filing.statusCode).toBe(201);
    expect(filing.json().filing.status).toBe("QUEUED");
    const updated = await inject(
      app,
      "POST",
      `/api/integrations/court/filings/${filing.json().filing.id}/status`,
      s.firm.token,
      { status: "ACCEPTED" }
    );
    expect(updated.json().filing.status).toBe("ACCEPTED");
  });
});

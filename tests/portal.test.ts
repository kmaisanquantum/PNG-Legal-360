import { describe, it, expect, afterAll } from "vitest";
import { buildServer } from "../src/server";
import { createSession } from "../src/lib/auth";
import { addUser, createFirm, inject, uploadFile } from "./helpers";

const app = buildServer();
afterAll(async () => {
  await app.close();
});

async function setupPortal() {
  const firm = await createFirm("PARTNER");
  const lawyer = await addUser(firm.tenant.id, "LAWYER");
  const clientA = await inject(app, "POST", "/api/clients", firm.token, {
    type: "ORGANISATION",
    name: `Portal Client A ${Math.random().toString(36).slice(2)}`,
  });
  const clientB = await inject(app, "POST", "/api/clients", firm.token, {
    type: "ORGANISATION",
    name: `Portal Client B ${Math.random().toString(36).slice(2)}`,
  });
  const matterA = await inject(app, "POST", "/api/matters", firm.token, {
    clientId: clientA.json().client.id,
    title: "Portal matter A",
    status: "OPEN",
    responsibleLawyerId: lawyer.user.id,
  });
  const matterB = await inject(app, "POST", "/api/matters", firm.token, {
    clientId: clientB.json().client.id,
    title: "Portal matter B",
    status: "OPEN",
  });
  const portalUser = await inject(app, "POST", `/api/clients/${clientA.json().client.id}/portal-user`, firm.token, {
    email: `portal-${Math.random().toString(36).slice(2)}@test.pg`,
    name: "Portal User",
    password: "Password1234",
  });
  expect(portalUser.statusCode).toBe(201);
  const { token } = await createSession(portalUser.json().user.id, firm.tenant.id, {});
  return {
    firm,
    lawyer,
    clientAId: clientA.json().client.id,
    clientBId: clientB.json().client.id,
    matterAId: matterA.json().matter.id,
    matterBId: matterB.json().matter.id,
    portalToken: token,
    portalUserId: portalUser.json().user.id,
  };
}

describe("client portal isolation", () => {
  it("shows only the client's own matters and invoices", async () => {
    const s = await setupPortal();
    const overview = await inject(app, "GET", "/api/portal/overview", s.portalToken);
    expect(overview.statusCode).toBe(200);
    expect(overview.json().matters).toHaveLength(1);
    expect(overview.json().matters[0].id).toBe(s.matterAId);

    const matters = await inject(app, "GET", "/api/portal/matters", s.portalToken);
    expect((matters.json().matters as { id: string }[]).map((m) => m.id)).toEqual([s.matterAId]);

    expect((await inject(app, "GET", `/api/portal/matters/${s.matterBId}`, s.portalToken)).statusCode).toBe(404);
    expect((await inject(app, "GET", `/api/portal/matters/${s.matterAId}`, s.portalToken)).statusCode).toBe(200);
  });

  it("blocks staff routes and other tenants' data", async () => {
    const s = await setupPortal();
    expect((await inject(app, "GET", "/api/clients", s.portalToken)).statusCode).toBe(403);
    expect((await inject(app, "GET", `/api/matters/${s.matterAId}`, s.portalToken)).statusCode).toBe(403);
    const other = await setupPortal();
    expect((await inject(app, "GET", `/api/portal/matters/${s.matterAId}`, other.portalToken)).statusCode).toBe(404);
  });

  it("shares only client-visible documents", async () => {
    const s = await setupPortal();
    const internal = await uploadFile(
      app,
      s.firm.token,
      `/api/matters/${s.matterAId}/documents`,
      "internal.txt",
      Buffer.from("internal note")
    );
    const clientDoc = await uploadFile(
      app,
      s.firm.token,
      `/api/matters/${s.matterAId}/documents`,
      "client.txt",
      Buffer.from("client copy")
    );
    await inject(app, "PATCH", `/api/documents/${clientDoc.json().document.id}`, s.firm.token, {
      visibility: "CLIENT",
    });

    const list = await inject(app, "GET", "/api/portal/documents", s.portalToken);
    const ids = (list.json().documents as { id: string }[]).map((d) => d.id);
    expect(ids).toContain(clientDoc.json().document.id);
    expect(ids).not.toContain(internal.json().document.id);

    const download = await inject(app, "GET", `/api/portal/documents/${clientDoc.json().document.id}/download`, s.portalToken);
    expect(download.statusCode).toBe(200);
    expect(download.body).toBe("client copy");
    expect(
      (await inject(app, "GET", `/api/portal/documents/${internal.json().document.id}/download`, s.portalToken)).statusCode
    ).toBe(403);
  });

  it("accepts appointment and enquiry requests", async () => {
    const s = await setupPortal();
    const appointment = await inject(app, "POST", "/api/portal/appointments", s.portalToken, {
      matterId: s.matterAId,
      preferredAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      notes: "Please advise on filing",
    });
    expect(appointment.statusCode).toBe(201);
    const enquiries = await inject(app, "POST", "/api/portal/enquiries", s.portalToken, {
      matterId: s.matterAId,
      subject: "Question about hearing",
      body: "What time should I arrive?",
    });
    expect(enquiries.statusCode).toBe(201);
    const list = await inject(app, "GET", "/api/portal/enquiries", s.portalToken);
    expect(list.json().enquiries).toHaveLength(1);
  });
});

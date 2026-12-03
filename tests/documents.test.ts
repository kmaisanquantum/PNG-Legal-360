import { describe, it, expect, afterAll } from "vitest";
import { buildServer } from "../src/server";
import { addUser, createFirm, inject, uploadFile } from "./helpers";

const app = buildServer();
afterAll(async () => {
  await app.close();
});

async function setup() {
  const firm = await createFirm("PARTNER");
  const lawyer = await addUser(firm.tenant.id, "LAWYER");
  const client = await inject(app, "POST", "/api/clients", firm.token, {
    type: "ORGANISATION",
    name: `Doc Client ${Math.random().toString(36).slice(2)}`,
  });
  const clientId = client.json().client.id;
  const matter = await inject(app, "POST", "/api/matters", firm.token, {
    clientId,
    title: "Document matter",
    status: "OPEN",
    responsibleLawyerId: lawyer.user.id,
  });
  return { firm, lawyer, clientId, matterId: matter.json().matter.id };
}

describe("document repositories and versions", () => {
  it("uploads, versions, searches and enforces restricted access", async () => {
    const s = await setup();
    const upload = await uploadFile(
      app,
      s.firm.token,
      `/api/matters/${s.matterId}/documents`,
      "land.txt",
      Buffer.from("Evidence of customary land ownership in Gulf Province")
    );
    expect(upload.statusCode).toBe(201);
    const doc = upload.json().document;
    expect(doc.version).toBe(1);

    const search = await inject(app, "GET", "/api/documents?q=customary", s.firm.token);
    expect(search.statusCode).toBe(200);
    expect((search.json().documents as { id: string }[]).some((d) => d.id === doc.id)).toBe(true);

    const version = await uploadFile(
      app,
      s.firm.token,
      `/api/documents/${doc.id}/versions`,
      "land-v2.txt",
      Buffer.from("Revised evidence of customary land ownership")
    );
    expect(version.statusCode).toBe(201);
    expect(version.json().document.version).toBe(2);
    const fetched = await inject(app, "GET", `/api/documents/${doc.id}`, s.firm.token);
    expect(fetched.json().document.versions).toHaveLength(2);

    const restricted = await inject(app, "PATCH", `/api/documents/${doc.id}`, s.firm.token, {
      visibility: "RESTRICTED",
    });
    expect(restricted.statusCode).toBe(200);
    expect((await inject(app, "GET", `/api/documents/${doc.id}`, s.lawyer.token)).statusCode).toBe(403);

    const share = await inject(app, "POST", `/api/documents/${doc.id}/share`, s.firm.token, {
      userId: s.lawyer.user.id,
    });
    expect(share.statusCode).toBe(201);
    expect((await inject(app, "GET", `/api/documents/${doc.id}`, s.lawyer.token)).statusCode).toBe(200);
  });

  it("generates documents from templates with merge fields", async () => {
    const s = await setup();
    const template = await inject(app, "POST", "/api/document-templates", s.firm.token, {
      name: "Engagement letter",
      category: "LETTER",
      body: "Dear {{client.name}},\nWe act for you in {{matter.reference}} — {{matter.title}}.\n{{firm.name}}\n{{unresolved.field}}",
    });
    expect(template.statusCode).toBe(201);
    const generated = await inject(
      app,
      "POST",
      `/api/document-templates/${template.json().template.id}/generate`,
      s.firm.token,
      { matterId: s.matterId, visibility: "CLIENT", values: { "firm.name": "Deeps Legal PNG" } }
    );
    expect(generated.statusCode).toBe(201);
    expect(generated.json().document.contentText).toContain("Document matter");
    expect(generated.json().document.contentText).toContain("Deeps Legal PNG");
    expect(generated.json().missingFields).toContain("unresolved.field");
  });

  it("blocks deletion while a retention policy is active", async () => {
    const s = await setup();
    const upload = await uploadFile(
      app,
      s.firm.token,
      `/api/matters/${s.matterId}/documents`,
      "retained.txt",
      Buffer.from("Keep me")
    );
    const id = upload.json().document.id;
    const future = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();
    expect((await inject(app, "PATCH", `/api/documents/${id}`, s.firm.token, { retentionUntil: future })).statusCode).toBe(200);
    const blocked = await inject(app, "DELETE", `/api/documents/${id}`, s.firm.token);
    expect(blocked.statusCode).toBe(400);
    expect((await inject(app, "PATCH", `/api/documents/${id}`, s.firm.token, { retentionUntil: null })).statusCode).toBe(200);
    expect((await inject(app, "DELETE", `/api/documents/${id}`, s.firm.token)).statusCode).toBe(200);
  });

  it("does not expose documents across tenants", async () => {
    const a = await setup();
    const b = await setup();
    const upload = await uploadFile(app, a.firm.token, `/api/matters/${a.matterId}/documents`, "a.txt", Buffer.from("A"));
    const cross = await inject(app, "GET", `/api/documents/${upload.json().document.id}`, b.firm.token);
    expect(cross.statusCode).toBe(404);
  });

  it("organises folders, enforces check-out and legal hold, and exposes the scan hook", async () => {
    const s = await setup();
    const upload = await uploadFile(
      app,
      s.firm.token,
      `/api/matters/${s.matterId}/documents`,
      "authorities.txt",
      Buffer.from("Supreme Court authorities")
    );
    expect(upload.statusCode).toBe(201);
    const id = upload.json().document.id;
    expect(upload.json().document.virusScanStatus).toBe("SKIPPED");

    const folder = await inject(app, "POST", "/api/document-folders", s.firm.token, {
      matterId: s.matterId,
      name: "Authorities",
    });
    expect(folder.statusCode).toBe(201);
    expect(folder.json().folder.path).toBe("/Authorities");

    const filed = await inject(app, "PATCH", `/api/documents/${id}`, s.firm.token, {
      folderId: folder.json().folder.id,
    });
    expect(filed.statusCode).toBe(200);

    expect((await inject(app, "POST", `/api/documents/${id}/checkout`, s.firm.token)).statusCode).toBe(200);
    expect((await inject(app, "POST", `/api/documents/${id}/checkout`, s.lawyer.token)).statusCode).toBe(400);
    expect((await inject(app, "POST", `/api/documents/${id}/checkin`, s.firm.token)).statusCode).toBe(200);

    const hold = await inject(app, "POST", `/api/documents/${id}/legal-hold`, s.firm.token, {
      hold: true,
      reason: "Anticipated litigation",
    });
    expect(hold.statusCode).toBe(200);
    expect((await inject(app, "DELETE", `/api/documents/${id}`, s.firm.token)).statusCode).toBe(400);
    expect(
      (await inject(app, "POST", `/api/documents/${id}/legal-hold`, s.firm.token, { hold: false })).statusCode
    ).toBe(200);
    expect((await inject(app, "POST", `/api/documents/${id}/scan`, s.firm.token)).statusCode).toBe(200);
    expect((await inject(app, "DELETE", `/api/documents/${id}`, s.firm.token)).statusCode).toBe(200);
  });
});

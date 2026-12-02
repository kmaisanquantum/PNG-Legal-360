import { describe, it, expect, afterAll } from "vitest";
import { buildServer } from "../src/server";
import { addUser, createFirm, inject, uploadFile } from "./helpers";

const app = buildServer();
afterAll(async () => {
  await app.close();
});

async function setup() {
  const firm = await createFirm("PARTNER");
  const lawyerA = await addUser(firm.tenant.id, "LAWYER");
  const lawyerB = await addUser(firm.tenant.id, "LAWYER");
  const clientA = await inject(app, "POST", "/api/clients", firm.token, {
    type: "ORGANISATION",
    name: `AI Client A ${Math.random().toString(36).slice(2)}`,
  });
  const clientB = await inject(app, "POST", "/api/clients", firm.token, {
    type: "ORGANISATION",
    name: `AI Client B ${Math.random().toString(36).slice(2)}`,
  });
  const matterA = await inject(app, "POST", "/api/matters", firm.token, {
    clientId: clientA.json().client.id,
    title: "AI matter A",
    status: "OPEN",
    responsibleLawyerId: lawyerA.user.id,
  });
  const matterB = await inject(app, "POST", "/api/matters", firm.token, {
    clientId: clientB.json().client.id,
    title: "AI matter B",
    status: "OPEN",
    responsibleLawyerId: lawyerB.user.id,
  });
  const matterAId = matterA.json().matter.id;
  const docA = await uploadFile(
    app,
    firm.token,
    `/api/matters/${matterAId}/documents`,
    "statement.txt",
    Buffer.from("The plaintiff claims customary land at Kikori was alienated in 2019.")
  );
  const docB = await uploadFile(
    app,
    firm.token,
    `/api/matters/${matterB.json().matter.id}/documents`,
    "other.txt",
    Buffer.from("This is matter B confidential material about Port Moresby.")
  );
  return {
    firm,
    lawyerA,
    lawyerB,
    clientAId: clientA.json().client.id,
    matterAId,
    matterBId: matterB.json().matter.id,
    docAId: docA.json().document.id,
    docBId: docB.json().document.id,
  };
}

describe("AI assistant safeguards", () => {
  it("retrieves only the matter's documents and labels the draft", async () => {
    const s = await setup();
    const res = await inject(app, "POST", "/api/ai/assist", s.lawyerA.token, {
      kind: "SUMMARY",
      matterId: s.matterAId,
      prompt: "Summarise the dispute",
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().label).toBe("Draft for review by a qualified legal professional");
    expect(res.json().interaction.output).toContain("Draft for review by a qualified legal professional");
    const names = (res.json().sources as { name: string }[]).map((x) => x.name);
    expect(names).toContain("statement.txt");
    expect(names).not.toContain("other.txt");
    expect(res.json().interaction.status).toBe("DRAFT");
  });

  it("enforces matter permissions and tenant isolation", async () => {
    const s = await setup();
    const blocked = await inject(app, "POST", "/api/ai/assist", s.lawyerB.token, {
      kind: "SUMMARY",
      matterId: s.matterAId,
      prompt: "Summarise",
    });
    expect(blocked.statusCode).toBe(403);

    const other = await setup();
    const cross = await inject(app, "POST", "/api/ai/assist", other.firm.token, {
      kind: "SUMMARY",
      matterId: s.matterAId,
      prompt: "Summarise",
    });
    expect(cross.statusCode).toBe(404);
  });

  it("excludes restricted documents from retrieval", async () => {
    const s = await setup();
    const secret = await uploadFile(
      app,
      s.firm.token,
      `/api/matters/${s.matterAId}/documents`,
      "restricted.txt",
      Buffer.from("Restricted advice about settlement authority")
    );
    await inject(app, "PATCH", `/api/documents/${secret.json().document.id}`, s.firm.token, {
      visibility: "RESTRICTED",
    });
    const res = await inject(app, "POST", "/api/ai/assist", s.lawyerA.token, {
      kind: "SUMMARY",
      matterId: s.matterAId,
      prompt: "Summarise",
    });
    expect(res.statusCode).toBe(201);
    const names = (res.json().sources as { name: string }[]).map((x) => x.name);
    expect(names).not.toContain("restricted.txt");
  });

  it("requires explicit acceptance before saving to the matter", async () => {
    const s = await setup();
    const assist = await inject(app, "POST", "/api/ai/assist", s.lawyerA.token, {
      kind: "DRAFT",
      matterId: s.matterAId,
      prompt: "Draft a chronology",
    });
    const id = assist.json().interaction.id;
    const accepted = await inject(app, "POST", `/api/ai/interactions/${id}/accept`, s.lawyerA.token, {
      name: "AI chronology",
      visibility: "INTERNAL",
    });
    expect(accepted.statusCode).toBe(201);
    expect(accepted.json().interaction.status).toBe("ACCEPTED");
    expect(accepted.json().document.contentText).toContain("Draft for review by a qualified legal professional");

    const again = await inject(app, "POST", `/api/ai/interactions/${id}/accept`, s.lawyerA.token, {});
    expect(again.statusCode).toBe(400);
  });

  it("can be switched off per tenant", async () => {
    const s = await setup();
    const off = await inject(app, "PATCH", "/api/config/settings", s.firm.token, { features: { ai: false } });
    expect(off.statusCode).toBe(200);
    const res = await inject(app, "POST", "/api/ai/assist", s.lawyerA.token, {
      kind: "SUMMARY",
      matterId: s.matterAId,
      prompt: "Summarise",
    });
    expect(res.statusCode).toBe(403);
  });
});

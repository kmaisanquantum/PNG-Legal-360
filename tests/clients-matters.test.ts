import { describe, it, expect, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { buildServer } from "../src/server";
import { addUser, createFirm, inject, uploadFile } from "./helpers";

const app = buildServer();
afterAll(async () => {
  await app.close();
});

async function makeClient(token: string, name: string) {
  const res = await inject(app, "POST", "/api/clients", token, { type: "ORGANISATION", name });
  return res;
}

describe("conflict of interest", () => {
  it("blocks a duplicate client and allows a documented partner override", async () => {
    const firm = await createFirm("PARTNER");
    const first = await makeClient(firm.token, "Pacific Holdings Ltd");
    expect(first.statusCode).toBe(201);

    const duplicate = await makeClient(firm.token, "Pacific Holdings Ltd");
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().code).toBe("CONFLICT");

    const override = await inject(app, "POST", "/api/clients", firm.token, {
      type: "ORGANISATION",
      name: "Pacific Holdings Limited",
      overrideConflict: true,
      overrideReason: "Same group, new instruction confirmed by partner",
    });
    expect(override.statusCode).toBe(201);
  });

  it("blocks matter opening against an existing client unless overridden", async () => {
    const firm = await createFirm("PARTNER");
    const client = await makeClient(firm.token, "Highlands Coffee Ltd");
    expect(client.statusCode).toBe(201);
    const opposing = await makeClient(firm.token, "Pacific Holdings Ltd");
    expect(opposing.statusCode).toBe(201);

    const blocked = await inject(app, "POST", "/api/matters", firm.token, {
      clientId: client.json().client.id,
      title: "Supply dispute",
      opposingParty: "Pacific Holdings Ltd",
      status: "OPEN",
    });
    expect(blocked.statusCode).toBe(409);

    const allowed = await inject(app, "POST", "/api/matters", firm.token, {
      clientId: client.json().client.id,
      title: "Supply dispute",
      opposingParty: "Pacific Holdings Ltd",
      status: "OPEN",
      overrideConflict: true,
      overrideReason: "Conflict waived in writing by both clients",
    });
    expect(allowed.statusCode).toBe(201);
    expect(allowed.json().matter.reference).toMatch(/^MAT-/);
  });

  it("returns conflict search results", async () => {
    const firm = await createFirm("PARTNER");
    await makeClient(firm.token, "Kumul Enterprises Ltd");
    const res = await inject(app, "GET", "/api/conflicts?query=Kumul%20Enterprises%20Ltd", firm.token);
    expect(res.statusCode).toBe(200);
    expect(res.json().result).toBe("CONFLICT");
    expect(res.json().matches.length).toBeGreaterThan(0);
  });
});

describe("matter-level access", () => {
  it("restricts an unassigned lawyer and honours explicit access grants", async () => {
    const firm = await createFirm("PARTNER");
    const lawyerA = await addUser(firm.tenant.id, "LAWYER");
    const lawyerB = await addUser(firm.tenant.id, "LAWYER");
    const client = await makeClient(firm.token, "Access Test Client");
    const matterRes = await inject(app, "POST", "/api/matters", firm.token, {
      clientId: client.json().client.id,
      title: "Access controlled matter",
      responsibleLawyerId: lawyerA.user.id,
      status: "OPEN",
    });
    expect(matterRes.statusCode).toBe(201);
    const matterId = matterRes.json().matter.id;

    expect((await inject(app, "GET", `/api/matters/${matterId}`, lawyerA.token)).statusCode).toBe(200);
    expect((await inject(app, "GET", `/api/matters/${matterId}`, lawyerB.token)).statusCode).toBe(403);

    const grantView = await inject(app, "POST", `/api/matters/${matterId}/access`, firm.token, {
      userId: lawyerB.user.id,
      accessLevel: "VIEW",
    });
    expect(grantView.statusCode).toBe(201);
    expect((await inject(app, "GET", `/api/matters/${matterId}`, lawyerB.token)).statusCode).toBe(200);
    expect(
      (await inject(app, "PATCH", `/api/matters/${matterId}`, lawyerB.token, { title: "Nope" })).statusCode
    ).toBe(403);

    await inject(app, "POST", `/api/matters/${matterId}/access`, firm.token, {
      userId: lawyerB.user.id,
      accessLevel: "EDIT",
    });
    expect(
      (await inject(app, "PATCH", `/api/matters/${matterId}`, lawyerB.token, { title: "Allowed edit" })).statusCode
    ).toBe(200);
  });
});

describe("effective-dated rate cards", () => {
  it("selects the rate in force on the billing date", async () => {
    const firm = await createFirm("PARTNER");
    const created = await inject(app, "POST", "/api/users", firm.token, {
      email: `rate-${randomUUID()}@test.pg`,
      name: "Rita Rate",
      password: "Password1234",
      role: "LAWYER",
      lawyer: { title: "Associate", hourlyRateToea: 50000 },
    });
    expect(created.statusCode).toBe(201);
    const userId = created.json().user.id;
    const lawyers = await inject(app, "GET", "/api/lawyers", firm.token);
    const profile = (lawyers.json().lawyers as { id: string; userId: string }[]).find((l) => l.userId === userId);
    expect(profile).toBeTruthy();

    const future = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    const addRate = await inject(app, "POST", `/api/lawyers/${profile!.id}/rates`, firm.token, {
      hourlyRateToea: 65000,
      effectiveFrom: future.toISOString(),
    });
    expect(addRate.statusCode).toBe(201);

    const now = new Date().toISOString();
    const before = await inject(app, "GET", `/api/lawyers/${profile!.id}/rate?date=${encodeURIComponent(now)}`, firm.token);
    expect(before.json().rateToea).toBe(50000);
    const later = new Date(Date.now() + 60 * 24 * 60 * 60 * 1000).toISOString();
    const after = await inject(app, "GET", `/api/lawyers/${profile!.id}/rate?date=${encodeURIComponent(later)}`, firm.token);
    expect(after.json().rateToea).toBe(65000);
  });
});

describe("court diary", () => {
  it("records an adjournment and creates a replacement hearing", async () => {
    const firm = await createFirm("PARTNER");
    const client = await makeClient(firm.token, "Diary Client");
    const matter = await inject(app, "POST", "/api/matters", firm.token, {
      clientId: client.json().client.id,
      title: "Diary matter",
      status: "OPEN",
    });
    const matterId = matter.json().matter.id;
    const entry = await inject(app, "POST", "/api/diary", firm.token, {
      matterId,
      type: "HEARING",
      title: "Directions hearing",
      scheduledAt: "2026-03-10T09:00:00.000Z",
      reminderAt: "2026-03-09T09:00:00.000Z",
    });
    expect(entry.statusCode).toBe(201);
    const adjourned = await inject(app, "POST", `/api/diary/${entry.json().entry.id}/adjourn`, firm.token, {
      scheduledAt: "2026-04-14T09:00:00.000Z",
      reason: "Court unavailable",
    });
    expect(adjourned.statusCode).toBe(201);
    expect(adjourned.json().original.status).toBe("ADJOURNED");
    expect(adjourned.json().replacement.status).toBe("SCHEDULED");
  });
});

describe("case files", () => {
  it("stores a per-matter file and serves it through a signed URL", async () => {
    const firm = await createFirm("PARTNER");
    const other = await createFirm("PARTNER");
    const client = await makeClient(firm.token, "File Client");
    const matter = await inject(app, "POST", "/api/matters", firm.token, {
      clientId: client.json().client.id,
      title: "File matter",
      status: "OPEN",
    });
    const matterId = matter.json().matter.id;
    const upload = await uploadFile(app, firm.token, `/api/matters/${matterId}/files`, "evidence.txt", Buffer.from("PNG evidence"));
    expect(upload.statusCode).toBe(201);
    const file = upload.json().file;
    expect(file.sizeBytes).toBe(12);

    const list = await inject(app, "GET", `/api/matters/${matterId}/files`, firm.token);
    expect(list.json().files).toHaveLength(1);

    const signed = await app.inject({ method: "GET", url: file.signedUrl });
    expect(signed.statusCode).toBe(200);
    expect(signed.body).toBe("PNG evidence");

    const cross = await inject(app, "GET", `/api/files/${file.id}`, other.token);
    expect(cross.statusCode).toBe(404);
  });
});

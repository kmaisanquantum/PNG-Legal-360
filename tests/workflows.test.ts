import { describe, it, expect, afterAll } from "vitest";
import { buildServer } from "../src/server";
import { addUser, createFirm, inject } from "./helpers";

const app = buildServer();
afterAll(async () => {
  await app.close();
});

async function setup() {
  const firm = await createFirm("PARTNER");
  const partner2 = await addUser(firm.tenant.id, "PARTNER");
  const lawyer = await addUser(firm.tenant.id, "LAWYER");
  const client = await inject(app, "POST", "/api/clients", firm.token, {
    type: "ORGANISATION",
    name: `Workflow Client ${Math.random().toString(36).slice(2)}`,
  });
  const matter = await inject(app, "POST", "/api/matters", firm.token, {
    clientId: client.json().client.id,
    title: "Workflow matter",
    status: "OPEN",
    responsibleLawyerId: lawyer.user.id,
  });
  const definition = await inject(app, "POST", "/api/workflows/definitions", firm.token, {
    name: `Matter closing ${Math.random().toString(36).slice(2)}`,
    entityType: "MATTER_CLOSE",
    steps: [{ name: "Partner sign-off", approverRole: "PARTNER", dueDays: 2 }],
  });
  expect(definition.statusCode).toBe(201);
  return {
    firm,
    partner2,
    lawyer,
    matterId: matter.json().matter.id,
    definitionId: definition.json().definition.id,
  };
}

describe("workflow automation", () => {
  it("closes a matter only after the approval step", async () => {
    const s = await setup();
    const started = await inject(app, "POST", "/api/workflows/instances", s.firm.token, {
      definitionId: s.definitionId,
      entityType: "MATTER_CLOSE",
      entityId: s.matterId,
      context: { summary: "Matter concluded and file archived" },
    });
    expect(started.statusCode).toBe(201);
    const instance = started.json().instance;
    expect(instance.status).toBe("IN_PROGRESS");
    const stepId = instance.steps[0].id;

    const blocked = await inject(app, "POST", `/api/workflows/steps/${stepId}/decide`, s.lawyer.token, {
      decision: "APPROVE",
    });
    expect(blocked.statusCode).toBe(403);

    const approved = await inject(app, "POST", `/api/workflows/steps/${stepId}/decide`, s.partner2.token, {
      decision: "APPROVE",
      comment: "Approved",
    });
    expect(approved.statusCode).toBe(200);
    expect(approved.json().instance.status).toBe("APPROVED");
    expect(approved.json().applied).toBe(true);

    const matter = await inject(app, "GET", `/api/matters/${s.matterId}`, s.firm.token);
    expect(matter.json().matter.status).toBe("CLOSED");
    expect(matter.json().matter.closureSummary).toContain("concluded");
  });

  it("rejects a workflow and leaves the matter open", async () => {
    const s = await setup();
    const started = await inject(app, "POST", "/api/workflows/instances", s.firm.token, {
      definitionId: s.definitionId,
      entityType: "MATTER_CLOSE",
      entityId: s.matterId,
      context: { summary: "Not ready" },
    });
    const stepId = started.json().instance.steps[0].id;
    const rejected = await inject(app, "POST", `/api/workflows/steps/${stepId}/decide`, s.partner2.token, {
      decision: "REJECT",
      comment: "Missing final account",
    });
    expect(rejected.statusCode).toBe(200);
    expect(rejected.json().instance.status).toBe("REJECTED");
    const matter = await inject(app, "GET", `/api/matters/${s.matterId}`, s.firm.token);
    expect(matter.json().matter.status).toBe("OPEN");
  });

  it("escalates overdue approvals", async () => {
    const s = await setup();
    const definition = await inject(app, "POST", "/api/workflows/definitions", s.firm.token, {
      name: `Overdue ${Math.random().toString(36).slice(2)}`,
      entityType: "MATTER_CLOSE",
      steps: [{ name: "Overdue step", approverRole: "PARTNER", dueDays: 0 }],
    });
    const started = await inject(app, "POST", "/api/workflows/instances", s.firm.token, {
      definitionId: definition.json().definition.id,
      entityType: "MATTER_CLOSE",
      entityId: s.matterId,
      context: { summary: "x" },
    });
    expect(started.statusCode).toBe(201);
    const run = await inject(app, "POST", "/api/workflows/run-escalations", s.firm.token, {});
    expect(run.statusCode).toBe(200);
    expect(run.json().escalated).toBeGreaterThanOrEqual(1);
    const fetched = await inject(app, "GET", `/api/workflows/instances/${started.json().instance.id}`, s.firm.token);
    expect(fetched.json().instance.status).toBe("ESCALATED");
  });

  it("does not expose another firm's workflow", async () => {
    const a = await setup();
    const b = await setup();
    const started = await inject(app, "POST", "/api/workflows/instances", a.firm.token, {
      definitionId: a.definitionId,
      entityType: "MATTER_CLOSE",
      entityId: a.matterId,
      context: { summary: "x" },
    });
    const cross = await inject(app, "GET", `/api/workflows/instances/${started.json().instance.id}`, b.firm.token);
    expect(cross.statusCode).toBe(404);
  });
});

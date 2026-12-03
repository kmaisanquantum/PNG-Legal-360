import { describe, it, expect, afterAll, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import { buildServer } from "../src/server";
import { config } from "../src/lib/config";
import { prisma, withTenant } from "../src/lib/tenant-db";
import { totp } from "../src/lib/totp";
import { addUser, cleanupFirm, createFirm, createClientRow, inject } from "./helpers";

const app = buildServer();

afterAll(async () => {
  await app.close();
});

async function makeMatter(token: string, clientId: string, responsibleLawyerId?: string) {
  const res = await inject(app, "POST", "/api/matters", token, {
    clientId,
    title: `Matter ${randomUUID().slice(0, 8)}`,
    status: "OPEN",
    responsibleLawyerId,
  });
  expect(res.statusCode).toBe(201);
  return res.json().matter;
}

describe("ethical walls", () => {
  it("blocks a named lawyer even when assigned and hides the matter from lists", async () => {
    const firm = await createFirm("PARTNER");
    const lawyer = await addUser(firm.tenant.id, "LAWYER");
    const client = await createClientRow(firm.tenant.id);
    const matter = await makeMatter(firm.token, client.id, lawyer.user.id);

    expect((await inject(app, "GET", `/api/matters/${matter.id}`, lawyer.token)).statusCode).toBe(200);

    const wall = await inject(app, "POST", `/api/matters/${matter.id}/ethical-walls`, firm.token, {
      userId: lawyer.user.id,
      reason: "Acting for the opposing party in a related transaction",
    });
    expect(wall.statusCode).toBe(201);

    expect((await inject(app, "GET", `/api/matters/${matter.id}`, lawyer.token)).statusCode).toBe(403);
    const list = await inject(app, "GET", "/api/matters", lawyer.token);
    expect(list.statusCode).toBe(200);
    expect(list.json().matters.some((m: { id: string }) => m.id === matter.id)).toBe(false);

    const audit = await withTenant(firm.tenant.id, (tx) =>
      tx.auditLog.findFirst({ where: { tenantId: firm.tenant.id, action: "ETHICAL_WALL_CREATED" } })
    );
    expect(audit).toBeTruthy();

    const removed = await inject(
      app,
      "DELETE",
      `/api/matters/${matter.id}/ethical-walls/${lawyer.user.id}`,
      firm.token
    );
    expect(removed.statusCode).toBe(200);
    expect((await inject(app, "GET", `/api/matters/${matter.id}`, lawyer.token)).statusCode).toBe(200);
    await cleanupFirm(firm.tenant.id);
  });

  it("prevents a non-partner from creating a wall", async () => {
    const firm = await createFirm("PARTNER");
    const lawyer = await addUser(firm.tenant.id, "LAWYER");
    const other = await addUser(firm.tenant.id, "LAWYER");
    const client = await createClientRow(firm.tenant.id);
    const matter = await makeMatter(firm.token, client.id, lawyer.user.id);
    const res = await inject(app, "POST", `/api/matters/${matter.id}/ethical-walls`, lawyer.token, {
      userId: other.user.id,
      reason: "Attempted self-managed wall",
    });
    expect(res.statusCode).toBe(403);
    await cleanupFirm(firm.tenant.id);
  });
});

describe("closure checklist and litigation history", () => {
  it("requires required closure items before closing and records litigation events", async () => {
    const firm = await createFirm("PARTNER");
    const client = await createClientRow(firm.tenant.id);
    const matter = await makeMatter(firm.token, client.id);

    const item = await inject(app, "POST", `/api/matters/${matter.id}/closure-items`, firm.token, {
      label: "Trust funds reconciled",
    });
    expect(item.statusCode).toBe(201);

    const blocked = await inject(app, "POST", `/api/matters/${matter.id}/close`, firm.token, {
      summary: "Matter concluded",
    });
    expect(blocked.statusCode).toBe(400);
    expect(blocked.json().error).toContain("closure checklist");

    const done = await inject(app, "PATCH", `/api/closure-items/${item.json().item.id}`, firm.token, {
      completed: true,
    });
    expect(done.statusCode).toBe(200);

    const closed = await inject(app, "POST", `/api/matters/${matter.id}/close`, firm.token, {
      summary: "Matter concluded",
    });
    expect(closed.statusCode).toBe(200);
    expect(closed.json().matter.status).toBe("CLOSED");

    const event = await inject(app, "POST", `/api/matters/${matter.id}/litigation`, firm.token, {
      eventDate: "2026-11-20",
      eventType: "Directions hearing",
      description: "Matter listed for directions",
      court: "Waigani National Court",
      outcome: "Directions issued",
    });
    expect(event.statusCode).toBe(201);
    const history = await inject(app, "GET", `/api/matters/${matter.id}/litigation`, firm.token);
    expect(history.statusCode).toBe(200);
    expect(history.json().events[0].eventType).toBe("Directions hearing");
    await cleanupFirm(firm.tenant.id);
  });
});

describe("daily attendance and timers", () => {
  it("records attendance per user per day and rejects cross-user writes", async () => {
    const firm = await createFirm("PARTNER");
    const lawyer = await addUser(firm.tenant.id, "LAWYER");
    const other = await addUser(firm.tenant.id, "LAWYER");

    const created = await inject(app, "POST", "/api/attendance", lawyer.token, {
      date: "2026-12-01",
      status: "PRESENT",
      checkIn: "2026-12-01T08:00:00.000Z",
      notes: "Port Moresby office",
    });
    expect(created.statusCode).toBe(201);

    const updated = await inject(app, "POST", "/api/attendance", lawyer.token, {
      date: "2026-12-01",
      status: "COURT",
    });
    expect(updated.statusCode).toBe(201);
    expect(updated.json().attendance.status).toBe("COURT");

    const forbidden = await inject(app, "POST", "/api/attendance", lawyer.token, {
      date: "2026-12-02",
      userId: other.user.id,
    });
    expect(forbidden.statusCode).toBe(403);
    await cleanupFirm(firm.tenant.id);
  });

  it("starts, stops and commits a timer into a time entry", async () => {
    const firm = await createFirm("PARTNER");
    const lawyer = await addUser(firm.tenant.id, "LAWYER");
    const profile = await inject(app, "POST", "/api/lawyers", firm.token, {
      userId: lawyer.user.id,
      hourlyRateToea: 60000,
    });
    expect(profile.statusCode).toBe(201);
    const client = await createClientRow(firm.tenant.id);
    const matter = await makeMatter(firm.token, client.id, lawyer.user.id);

    const started = await inject(app, "POST", "/api/timers", lawyer.token, {
      matterId: matter.id,
      narrative: "Drafting statement of claim",
    });
    expect(started.statusCode).toBe(201);
    const timerId = started.json().timer.id;

    const second = await inject(app, "POST", "/api/timers", lawyer.token, { matterId: matter.id });
    expect(second.statusCode).toBe(400);

    const stopped = await inject(app, "POST", `/api/timers/${timerId}/stop`, lawyer.token, {});
    expect(stopped.statusCode).toBe(200);
    expect(stopped.json().timer.minutes).toBeGreaterThanOrEqual(1);

    const committed = await inject(app, "POST", `/api/timers/${timerId}/commit`, lawyer.token, {});
    expect(committed.statusCode).toBe(201);
    expect(committed.json().timeEntry.minutes).toBeGreaterThanOrEqual(1);
    await cleanupFirm(firm.tenant.id);
  });
});

describe("report exports and security headers", () => {
  it("returns a PDF report", async () => {
    const firm = await createFirm("PARTNER");
    const res = await app.inject({
      method: "GET",
      url: "/api/reports/wip?format=pdf",
      headers: { authorization: `Bearer ${firm.token}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("application/pdf");
    expect(res.body.slice(0, 8)).toBe("%PDF-1.4");
    await cleanupFirm(firm.tenant.id);
  });

  it("sets security headers and blocks cross-origin mutations", async () => {
    const health = await app.inject({ method: "GET", url: "/api/health" });
    expect(health.headers["x-content-type-options"]).toBe("nosniff");
    expect(health.headers["x-frame-options"]).toBe("DENY");
    expect(String(health.headers["content-security-policy"])).toContain("default-src 'self'");

    const blocked = await app.inject({
      method: "POST",
      url: "/api/auth/password/forgot",
      headers: { origin: "https://evil.example" },
      payload: { email: "attacker@example.com" },
    });
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().code).toBe("CSRF_ORIGIN");
  });

  it("accepts same-origin mutations behind a reverse proxy", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: {
        origin: "https://pnglegal360.example",
        host: "app:3000",
        "x-forwarded-host": "pnglegal360.example",
        "x-forwarded-proto": "https",
      },
      payload: { email: "nobody@example.com", password: "wrong-password" },
    });
    expect(res.statusCode).toBe(401);
  });

  it("accepts a browser same-origin request when the proxy hides the public host", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: {
        origin: "https://pnglegal360.example",
        host: "app:3000",
        "sec-fetch-site": "same-origin",
      },
      payload: { email: "nobody@example.com", password: "wrong-password" },
    });
    expect(res.statusCode).toBe(401);
  });

  it("still blocks a cross-site browser request that lies about its host", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: {
        origin: "https://evil.example",
        host: "app:3000",
        "sec-fetch-site": "cross-site",
      },
      payload: { email: "attacker@example.com", password: "wrong-password" },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe("CSRF_ORIGIN");
  });
});

describe("platform super-admin MFA", () => {
  const adminEmail = config.platformAdminEmail;

  beforeAll(async () => {
    await prisma.user.updateMany({
      where: { email: adminEmail },
      data: { mfaEnabled: false, mfaSecretEnc: null, failedAttempts: 0, lockedUntil: null },
    });
  });

  afterAll(async () => {
    await prisma.user.updateMany({
      where: { email: adminEmail },
      data: { mfaEnabled: false, mfaSecretEnc: null, failedAttempts: 0, lockedUntil: null },
    });
  });

  it("enrols TOTP and requires it on the next sign-in", async () => {
    const password = config.platformAdminPassword || config.platformToken;
    const login = await app.inject({
      method: "POST",
      url: "/api/platform/auth/login",
      payload: { email: adminEmail, password },
    });
    expect(login.statusCode).toBe(200);
    const cookie = String(login.headers["set-cookie"]).split(";")[0];

    const setup = await app.inject({
      method: "POST",
      url: "/api/platform/auth/mfa/setup",
      headers: { cookie },
      payload: {},
    });
    expect(setup.statusCode).toBe(200);
    const secret = setup.json().secret as string;

    const enable = await app.inject({
      method: "POST",
      url: "/api/platform/auth/mfa/enable",
      headers: { cookie },
      payload: { code: totp(secret) },
    });
    expect(enable.statusCode).toBe(200);

    const noCode = await app.inject({
      method: "POST",
      url: "/api/platform/auth/login",
      payload: { email: adminEmail, password },
    });
    expect(noCode.statusCode).toBe(401);
    expect(noCode.json().code).toBe("MFA_REQUIRED");

    const withCode = await app.inject({
      method: "POST",
      url: "/api/platform/auth/login",
      payload: { email: adminEmail, password, totp: totp(secret) },
    });
    expect(withCode.statusCode).toBe(200);
    expect(withCode.json().user.mfaEnabled).toBe(true);
  });
});

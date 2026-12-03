import { describe, it, expect, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { buildServer } from "../src/server";
import { config } from "../src/lib/config";
import { hashPassword } from "../src/lib/auth";
import { prisma } from "../src/lib/tenant-db";
import { addUser, createFirm, inject } from "./helpers";

const app = buildServer();
afterAll(async () => {
  await app.close();
});

function platformHeader() {
  return { "x-platform-token": config.platformToken };
}

async function onboard(planCode: "STARTER" | "PROFESSIONAL" | "ENTERPRISE" = "STARTER") {
  const slug = `firm-${randomUUID().slice(0, 8)}`;
  const res = await app.inject({
    method: "POST",
    url: "/api/onboarding",
    payload: {
      firmName: "PNG Test Law",
      slug,
      adminName: "Admin Lawyer",
      adminEmail: `admin-${slug}@test.pg`,
      password: "Password1234",
      planCode,
      address: "Level 2, Douglas Street, Port Moresby",
      phone: "+675 321 0000",
    },
  });
  return { res, slug };
}

describe("tenant onboarding", () => {
  it("creates a trial tenant with defaults and a working admin login", async () => {
    const plans = await inject(app, "GET", "/api/plans");
    expect(plans.statusCode).toBe(200);
    expect((plans.json().plans as unknown[]).length).toBeGreaterThanOrEqual(3);

    const { res } = await onboard("STARTER");
    expect(res.statusCode).toBe(201);
    const token = res.json().token as string;
    const me = await inject(app, "GET", "/api/auth/me", token);
    expect(me.statusCode).toBe(200);
    expect(me.json().role).toBe("ADMIN");
    expect(me.json().tenant.name).toBe("PNG Test Law");

    const subscription = await inject(app, "GET", "/api/subscription", token);
    expect(subscription.statusCode).toBe(200);
    expect(subscription.json().subscription.status).toBe("TRIAL");
    expect(subscription.json().subscription.planCode).toBe("STARTER");
    expect(subscription.json().trialDaysLeft).toBeGreaterThan(0);

    const caseTypes = await inject(app, "GET", "/api/config/case-types", token);
    expect((caseTypes.json().caseTypes as unknown[]).length).toBeGreaterThan(0);
    const courts = await inject(app, "GET", "/api/config/courts", token);
    expect((courts.json().courts as unknown[]).length).toBeGreaterThan(0);
  });

  it("rejects a duplicate slug", async () => {
    const { res } = await onboard("STARTER");
    const slug = res.json().tenant.slug as string;
    const duplicate = await app.inject({
      method: "POST",
      url: "/api/onboarding",
      payload: {
        firmName: "Another Firm",
        slug,
        adminName: "Admin",
        adminEmail: `other-${randomUUID()}@test.pg`,
        password: "Password1234",
      },
    });
    expect(duplicate.statusCode).toBe(409);
  });
});

describe("plan limits and trials", () => {
  it("enforces user and matter limits", async () => {
    const firm = await createFirm("ADMIN", { plan: { limits: { users: 1, matters: 1, storageMb: 1, aiRequests: 1 } } });
    const user = await inject(app, "POST", "/api/users", firm.token, {
      email: `blocked-${randomUUID()}@test.pg`,
      name: "Blocked",
      password: "Password1234",
      role: "LAWYER",
    });
    expect(user.statusCode).toBe(403);
    expect(user.json().error).toContain("limit");

    const client = await inject(app, "POST", "/api/clients", firm.token, {
      type: "INDIVIDUAL",
      name: `Limit Client ${randomUUID().slice(0, 8)}`,
    });
    const clientId = client.json().client.id;
    const first = await inject(app, "POST", "/api/matters", firm.token, { clientId, title: "First" });
    expect(first.statusCode).toBe(201);
    const second = await inject(app, "POST", "/api/matters", firm.token, { clientId, title: "Second" });
    expect(second.statusCode).toBe(403);
  });

  it("blocks writes after the trial expires but keeps reads", async () => {
    const firm = await createFirm("ADMIN", {
      plan: {
        limits: { users: 5, matters: 5, storageMb: 100, aiRequests: 10 },
        status: "TRIAL",
        trialEndsAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
      },
    });
    const read = await inject(app, "GET", "/api/clients", firm.token);
    expect(read.statusCode).toBe(200);
    const write = await inject(app, "POST", "/api/clients", firm.token, {
      type: "INDIVIDUAL",
      name: "Expired Trial Client",
    });
    expect(write.statusCode).toBe(402);
    expect(write.json().code).toBe("TRIAL_EXPIRED");
  });

  it("prevents a downgrade below current usage and bills subscriptions", async () => {
    const { res } = await onboard("PROFESSIONAL");
    const token = res.json().token as string;
    for (let i = 0; i < 3; i += 1) {
      const created = await inject(app, "POST", "/api/users", token, {
        email: `member-${randomUUID()}@test.pg`,
        name: `Member ${i}`,
        password: "Password1234",
        role: "LAWYER",
      });
      expect(created.statusCode).toBe(201);
    }
    const downgrade = await inject(app, "POST", "/api/subscription/change", token, { planCode: "STARTER" });
    expect(downgrade.statusCode).toBe(400);
    expect(downgrade.json().error).toContain("exceeds");

    const invoice = await inject(app, "POST", "/api/subscription/invoices", token, {});
    expect(invoice.statusCode).toBe(201);
    expect(invoice.json().invoice.amountToea).toBe(150000);
    expect(invoice.json().invoice.gstToea).toBe(15000);
    expect(invoice.json().invoice.totalToea).toBe(165000);
    const paid = await inject(app, "POST", `/api/subscription/invoices/${invoice.json().invoice.id}/pay`, token, {
      reference: "BSP-REF-001",
    });
    expect(paid.statusCode).toBe(200);
    expect(paid.json().invoice.status).toBe("PAID");

    const snapshot = await inject(app, "POST", "/api/subscription/usage/snapshot", token, {});
    expect(snapshot.statusCode).toBe(200);
    expect(snapshot.json().records).toHaveLength(4);
  });
});

describe("platform console", () => {
  it("signs in the configured platform account with an HttpOnly cookie", async () => {
    const previousEmail = config.platformAdminEmail;
    const previousPassword = config.platformAdminPassword;
    config.platformAdminEmail = "kmaisan@pnglegal360.pg";
    config.platformAdminPassword = "platform-test-password";
    try {
      const invalid = await app.inject({
        method: "POST",
        url: "/api/platform/auth/login",
        payload: { email: config.platformAdminEmail, password: "wrong-password" },
      });
      expect(invalid.statusCode).toBe(401);

      const login = await app.inject({
        method: "POST",
        url: "/api/platform/auth/login",
        payload: { email: config.platformAdminEmail, password: config.platformAdminPassword },
      });
      expect(login.statusCode).toBe(200);
      const setCookie = login.headers["set-cookie"];
      const cookieHeader = (Array.isArray(setCookie) ? setCookie[0] : setCookie)?.split(";")[0];
      expect(cookieHeader).toContain("dl360_platform_session=");
      expect(setCookie).toContain("HttpOnly");

      const me = await app.inject({
        method: "GET",
        url: "/api/platform/auth/me",
        headers: { cookie: cookieHeader },
      });
      expect(me.statusCode).toBe(200);
      expect(me.json().user.email).toBe(config.platformAdminEmail);
    } finally {
      config.platformAdminEmail = previousEmail;
      config.platformAdminPassword = previousPassword;
    }
  });

  it("accepts the platform token when no dedicated platform password is set", async () => {
    const previousPassword = config.platformAdminPassword;
    const previousToken = process.env.PLATFORM_ADMIN_TOKEN;
    config.platformAdminPassword = "";
    process.env.PLATFORM_ADMIN_TOKEN = "platform-token-fallback-test";
    try {
      const login = await app.inject({
        method: "POST",
        url: "/api/platform/auth/login",
        remoteAddress: "10.0.0.11",
        payload: { email: config.platformAdminEmail, password: "platform-token-fallback-test" },
      });
      expect(login.statusCode).toBe(200);
    } finally {
      config.platformAdminPassword = previousPassword;
      if (previousToken === undefined) delete process.env.PLATFORM_ADMIN_TOKEN;
      else process.env.PLATFORM_ADMIN_TOKEN = previousToken;
    }
  });

  it("accepts the platform admin account password when no dedicated platform password is set", async () => {
    const previousEmail = config.platformAdminEmail;
    const previousPassword = config.platformAdminPassword;
    const email = `platform-${randomUUID()}@test.pg`;
    const accountPassword = "PlatformAccountPass123!";
    await prisma.user.create({
      data: { email, name: "Platform Account", passwordHash: await hashPassword(accountPassword) },
    });
    config.platformAdminEmail = email;
    config.platformAdminPassword = "";
    try {
      const login = await app.inject({
        method: "POST",
        url: "/api/platform/auth/login",
        remoteAddress: "10.0.0.12",
        payload: { email, password: accountPassword },
      });
      expect(login.statusCode).toBe(200);
    } finally {
      config.platformAdminEmail = previousEmail;
      config.platformAdminPassword = previousPassword;
    }
  });

  it("does not accept the platform token when a dedicated password is set", async () => {
    const previousPassword = config.platformAdminPassword;
    const previousToken = process.env.PLATFORM_ADMIN_TOKEN;
    config.platformAdminPassword = "dedicated-platform-password";
    process.env.PLATFORM_ADMIN_TOKEN = "platform-token-fallback-test";
    try {
      const login = await app.inject({
        method: "POST",
        url: "/api/platform/auth/login",
        remoteAddress: "10.0.0.13",
        payload: { email: config.platformAdminEmail, password: "platform-token-fallback-test" },
      });
      expect(login.statusCode).toBe(401);
    } finally {
      config.platformAdminPassword = previousPassword;
      if (previousToken === undefined) delete process.env.PLATFORM_ADMIN_TOKEN;
      else process.env.PLATFORM_ADMIN_TOKEN = previousToken;
    }
  });

  it("returns a retry hint when platform login is rate limited", async () => {
    const previousPassword = config.platformAdminPassword;
    config.platformAdminPassword = "rate-limit-test-password";
    try {
      for (let attempt = 0; attempt < 10; attempt++) {
        const response = await app.inject({
          method: "POST",
          url: "/api/platform/auth/login",
          remoteAddress: "10.0.0.99",
          payload: { email: config.platformAdminEmail, password: "wrong-password" },
        });
        expect(response.statusCode).toBe(401);
      }

      const limited = await app.inject({
        method: "POST",
        url: "/api/platform/auth/login",
        remoteAddress: "10.0.0.99",
        payload: { email: config.platformAdminEmail, password: "wrong-password" },
      });
      expect(limited.statusCode).toBe(429);
      expect(limited.json().retryAfter).toBeGreaterThan(0);
      expect(limited.json().error).toMatch(/Try again in/);
    } finally {
      config.platformAdminPassword = previousPassword;
    }
  });

  it("suspends and reactivates a tenant", async () => {
    const firm = await createFirm("ADMIN");
    const suspended = await app.inject({
      method: "POST",
      url: `/api/platform/tenants/${firm.tenant.id}/suspend`,
      headers: platformHeader(),
    });
    expect(suspended.statusCode).toBe(200);
    expect((await inject(app, "GET", "/api/clients", firm.token)).statusCode).toBe(403);

    const reactivated = await app.inject({
      method: "POST",
      url: `/api/platform/tenants/${firm.tenant.id}/reactivate`,
      headers: platformHeader(),
    });
    expect(reactivated.statusCode).toBe(200);
    expect((await inject(app, "GET", "/api/clients", firm.token)).statusCode).toBe(200);

    const analytics = await app.inject({ method: "GET", url: "/api/platform/analytics", headers: platformHeader() });
    expect(analytics.statusCode).toBe(200);
    expect(analytics.json().tenants.total).toBeGreaterThan(0);
  });

  it("requires explicit tenant consent for impersonation and audits every step", async () => {
    const firm = await createFirm("ADMIN");
    const target = await addUser(firm.tenant.id, "LAWYER");

    const request = await app.inject({
      method: "POST",
      url: "/api/platform/impersonation/request",
      headers: platformHeader(),
      payload: { tenantId: firm.tenant.id, targetUserId: target.user.id, reason: "Support investigation" },
    });
    expect(request.statusCode).toBe(201);
    const id = request.json().session.id;

    const premature = await app.inject({
      method: "POST",
      url: `/api/platform/impersonation/${id}/start`,
      headers: platformHeader(),
    });
    expect(premature.statusCode).toBe(403);

    const consent = await inject(app, "POST", `/api/impersonation/${id}/consent`, firm.token, {
      consentReference: "Written authority ref 42",
    });
    expect(consent.statusCode).toBe(200);
    expect(consent.json().session.status).toBe("CONSENTED");

    const started = await app.inject({
      method: "POST",
      url: `/api/platform/impersonation/${id}/start`,
      headers: platformHeader(),
    });
    expect(started.statusCode).toBe(200);
    const impersonationToken = started.json().token as string;
    const me = await inject(app, "GET", "/api/auth/me", impersonationToken);
    expect(me.statusCode).toBe(200);
    expect(me.json().user.email).toBe(target.user.email);

    const audit = await inject(app, "GET", "/api/audit?limit=50", firm.token);
    const actions = (audit.json().entries as { action: string }[]).map((e) => e.action);
    expect(actions).toContain("IMPERSONATION_REQUESTED");
    expect(actions).toContain("IMPERSONATION_CONSENTED");
    expect(actions).toContain("IMPERSONATION_STARTED");

    const ended = await app.inject({
      method: "POST",
      url: `/api/platform/impersonation/${id}/end`,
      headers: platformHeader(),
    });
    expect(ended.statusCode).toBe(200);
    expect((await inject(app, "GET", "/api/auth/me", impersonationToken)).statusCode).toBe(401);
  });

  it("exports only the requested tenant's data", async () => {
    const a = await createFirm("ADMIN");
    const b = await createFirm("ADMIN");
    const clientA = await inject(app, "POST", "/api/clients", a.token, {
      type: "ORGANISATION",
      name: "Export Alpha Ltd",
    });
    await inject(app, "POST", "/api/clients", b.token, { type: "ORGANISATION", name: "Export Beta Ltd" });

    const exported = await app.inject({
      method: "GET",
      url: `/api/platform/tenants/${a.tenant.id}/export`,
      headers: platformHeader(),
    });
    expect(exported.statusCode).toBe(200);
    const names = (exported.json().clients as { name: string }[]).map((c) => c.name);
    expect(names).toContain("Export Alpha Ltd");
    expect(names).not.toContain("Export Beta Ltd");

    const own = await inject(app, "GET", "/api/tenant/export", a.token);
    expect(own.statusCode).toBe(200);
    const ownNames = (own.json().clients as { name: string }[]).map((c) => c.name);
    expect(ownNames).toContain("Export Alpha Ltd");
    expect(ownNames).not.toContain("Export Beta Ltd");
  });

  it("handles support tickets end to end", async () => {
    const firm = await createFirm("ADMIN");
    const created = await inject(app, "POST", "/api/support/tickets", firm.token, {
      subject: "Cannot print invoice",
      body: "The print button does nothing.",
      priority: "HIGH",
    });
    expect(created.statusCode).toBe(201);
    const list = await app.inject({ method: "GET", url: "/api/platform/tickets", headers: platformHeader() });
    expect(list.statusCode).toBe(200);
    expect((list.json().tickets as { id: string }[]).some((t) => t.id === created.json().ticket.id)).toBe(true);
    const updated = await app.inject({
      method: "PATCH",
      url: `/api/platform/tenants/${firm.tenant.id}/tickets/${created.json().ticket.id}`,
      headers: platformHeader(),
      payload: { status: "RESOLVED", resolution: "Browser cache cleared" },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().ticket.status).toBe("RESOLVED");
  });
});

import { describe, it, expect, afterAll } from "vitest";
import { buildServer } from "../src/server";
import { createFirm, inject, PASSWORD } from "./helpers";
import { totp } from "../src/lib/totp";

const app = buildServer();
afterAll(async () => {
  await app.close();
});

describe("authentication", () => {
  it("logs in with email and password and sets a secure cookie", async () => {
    const firm = await createFirm("PARTNER");
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: firm.user.email, password: PASSWORD },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.token).toBeTruthy();
    expect(body.role).toBe("PARTNER");
    const cookie = res.headers["set-cookie"];
    expect(String(cookie)).toContain("dl360_session=");
    expect(String(cookie)).toContain("HttpOnly");

    const me = await inject(app, "GET", "/api/auth/me", body.token);
    expect(me.statusCode).toBe(200);
    expect(me.json().user.email).toBe(firm.user.email);
    expect(me.json().permissions).toContain("matter:read");
  });

  it("rejects a wrong password", async () => {
    const firm = await createFirm("LAWYER");
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: firm.user.email, password: "WrongPassword123" },
    });
    expect(res.statusCode).toBe(401);
  });

  it("locks an account after five failed attempts", async () => {
    const firm = await createFirm("LAWYER");
    for (let i = 0; i < 5; i += 1) {
      const res = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { email: firm.user.email, password: "WrongPassword123" },
      });
      expect(res.statusCode).toBe(401);
    }
    const locked = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: firm.user.email, password: PASSWORD },
    });
    expect(locked.statusCode).toBe(423);
  });

  it("enforces optional TOTP MFA", async () => {
    const firm = await createFirm("PARTNER");
    const setup = await inject(app, "POST", "/api/auth/mfa/setup", firm.token, {});
    expect(setup.statusCode).toBe(200);
    const secret = setup.json().secret as string;
    expect(setup.json().otpauth).toContain("otpauth://totp/");
    const enable = await inject(app, "POST", "/api/auth/mfa/enable", firm.token, { code: totp(secret) });
    expect(enable.statusCode).toBe(200);

    const without = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: firm.user.email, password: PASSWORD },
    });
    expect(without.statusCode).toBe(401);
    expect(without.json().mfaRequired).toBe(true);

    const withCode = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: firm.user.email, password: PASSWORD, totp: totp(secret) },
    });
    expect(withCode.statusCode).toBe(200);
  });

  it("resets a password with a single-use token", async () => {
    const firm = await createFirm("PARTNER");
    const forgot = await app.inject({
      method: "POST",
      url: "/api/auth/password/forgot",
      payload: { email: firm.user.email },
    });
    expect(forgot.statusCode).toBe(200);
    const token = forgot.json().resetToken as string;
    expect(token).toBeTruthy();

    const reset = await app.inject({
      method: "POST",
      url: "/api/auth/password/reset",
      payload: { token, password: "NewPassword123" },
    });
    expect(reset.statusCode).toBe(200);

    const oldLogin = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: firm.user.email, password: PASSWORD },
    });
    expect(oldLogin.statusCode).toBe(401);
    const newLogin = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: firm.user.email, password: "NewPassword123" },
    });
    expect(newLogin.statusCode).toBe(200);

    const reuse = await app.inject({
      method: "POST",
      url: "/api/auth/password/reset",
      payload: { token, password: "AnotherPassword123" },
    });
    expect(reuse.statusCode).toBe(400);
  });
});

describe("role permissions", () => {
  it("blocks a lawyer from managing users but allows a partner", async () => {
    const firm = await createFirm("PARTNER");
    const lawyer = await (await import("./helpers")).addUser(firm.tenant.id, "LAWYER");
    const blocked = await inject(app, "POST", "/api/users", lawyer.token, {
      email: `new-${Date.now()}@test.pg`,
      name: "New User",
      password: "Password1234",
      role: "PARALEGAL",
    });
    expect(blocked.statusCode).toBe(403);

    const allowed = await inject(app, "POST", "/api/users", firm.token, {
      email: `new-${Date.now()}@test.pg`,
      name: "New User",
      password: "Password1234",
      role: "PARALEGAL",
    });
    expect(allowed.statusCode).toBe(201);
  });

  it("switches between firms the user belongs to", async () => {
    const first = await createFirm("PARTNER");
    const { prisma } = await import("../src/lib/tenant-db");
    const { withTenant } = await import("../src/lib/tenant-db");
    const second = await prisma.tenant.create({
      data: { name: "Second Firm", slug: `second-${Date.now()}` },
    });
    await withTenant(second.id, (tx) =>
      tx.membership.create({ data: { tenantId: second.id, userId: first.user.id, role: "LAWYER" } })
    );
    const res = await inject(app, "POST", "/api/auth/switch-tenant", first.token, { tenantId: second.id });
    expect(res.statusCode).toBe(200);
    expect(res.json().tenant.id).toBe(second.id);
    expect(res.json().role).toBe("LAWYER");
  });
});

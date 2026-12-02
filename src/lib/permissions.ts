import type { Role } from "@prisma/client";
import { forbidden } from "./errors";
import type { AuthContext } from "./auth";

export const PERMISSIONS = [
  "tenant:manage",
  "settings:manage",
  "user:manage",
  "audit:read",
  "client:read",
  "client:write",
  "kyc:manage",
  "conflict:check",
  "lawyer:read",
  "lawyer:write",
  "matter:read",
  "matter:write",
  "matter:close",
  "diary:read",
  "diary:write",
  "file:read",
  "file:write",
  "time:read",
  "time:write",
  "billing:read",
  "billing:write",
  "billing:approve",
  "payment:read",
  "payment:write",
  "trust:read",
  "trust:write",
  "trust:approve",
  "document:read",
  "document:write",
  "workflow:read",
  "workflow:write",
  "report:read",
  "ai:use",
  "integration:manage",
  "apikey:manage",
  "portal:manage",
  "support:create",
  "subscription:manage",
  "export:tenant",
] as const;

export type Permission = (typeof PERMISSIONS)[number];

const ALL: Permission[] = [...PERMISSIONS];

const PARTNER: Permission[] = [
  "settings:manage",
  "user:manage",
  "audit:read",
  "client:read",
  "client:write",
  "kyc:manage",
  "conflict:check",
  "lawyer:read",
  "lawyer:write",
  "matter:read",
  "matter:write",
  "matter:close",
  "diary:read",
  "diary:write",
  "file:read",
  "file:write",
  "time:read",
  "time:write",
  "billing:read",
  "billing:write",
  "billing:approve",
  "payment:read",
  "payment:write",
  "trust:read",
  "trust:write",
  "trust:approve",
  "document:read",
  "document:write",
  "workflow:read",
  "workflow:write",
  "report:read",
  "ai:use",
  "integration:manage",
  "apikey:manage",
  "portal:manage",
  "support:create",
  "subscription:manage",
  "export:tenant",
];

const LAWYER: Permission[] = [
  "client:read",
  "client:write",
  "kyc:manage",
  "conflict:check",
  "lawyer:read",
  "matter:read",
  "matter:write",
  "diary:read",
  "diary:write",
  "file:read",
  "file:write",
  "time:read",
  "time:write",
  "billing:read",
  "payment:read",
  "trust:read",
  "document:read",
  "document:write",
  "workflow:read",
  "report:read",
  "ai:use",
  "portal:manage",
  "support:create",
];

const PARALEGAL: Permission[] = [
  "client:read",
  "conflict:check",
  "lawyer:read",
  "matter:read",
  "matter:write",
  "diary:read",
  "diary:write",
  "file:read",
  "file:write",
  "time:read",
  "time:write",
  "billing:read",
  "document:read",
  "document:write",
  "workflow:read",
  "support:create",
];

const FINANCE: Permission[] = [
  "client:read",
  "matter:read",
  "time:read",
  "billing:read",
  "billing:write",
  "payment:read",
  "payment:write",
  "trust:read",
  "trust:write",
  "report:read",
  "document:read",
  "support:create",
  "export:tenant",
];

const CLIENT: Permission[] = [];

const MATRIX: Record<Role, Permission[]> = {
  ADMIN: ALL,
  PARTNER,
  LAWYER,
  PARALEGAL,
  FINANCE,
  CLIENT,
};

export function permissionsFor(role: Role): Set<Permission> {
  return new Set(MATRIX[role] ?? []);
}

export function hasPermission(role: Role, permission: Permission): boolean {
  return (MATRIX[role] ?? []).includes(permission);
}

export function assertPermission(auth: AuthContext, permission: Permission): void {
  if (auth.isApiKey) throw forbidden("API keys cannot use this endpoint");
  if (!auth.permissions.has(permission)) throw forbidden(`Missing permission: ${permission}`);
}

export function hasScope(auth: AuthContext, scope: string): boolean {
  return Boolean(auth.scopes?.includes(scope));
}

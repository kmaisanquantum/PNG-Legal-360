-- Run AFTER `prisma migrate` creates tables. The app must connect as a
-- NON-superuser, non-owner role (RLS is bypassed by superusers/owners).
-- CREATE ROLE app_user LOGIN PASSWORD '<from secrets manager>';

GRANT SELECT, INSERT, UPDATE, DELETE ON "Membership" TO app_user;
GRANT SELECT, INSERT ON "AuditLog" TO app_user;      -- no UPDATE/DELETE
GRANT SELECT, INSERT, UPDATE ON "Tenant", "User" TO app_user;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO app_user;

-- Tenant context is set per transaction: SELECT set_config('app.tenant_id', $1, true)
CREATE OR REPLACE FUNCTION app_tenant() RETURNS uuid
LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('app.tenant_id', true), '')::uuid $$;

ALTER TABLE "Membership" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Membership" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "Membership"
  USING ("tenantId" = app_tenant()) WITH CHECK ("tenantId" = app_tenant());

ALTER TABLE "AuditLog" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AuditLog" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "AuditLog"
  USING ("tenantId" = app_tenant()) WITH CHECK ("tenantId" = app_tenant());

CREATE OR REPLACE FUNCTION audit_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'AuditLog is append-only'; END $$;
CREATE TRIGGER audit_no_update BEFORE UPDATE OR DELETE ON "AuditLog"
  FOR EACH ROW EXECUTE FUNCTION audit_immutable();

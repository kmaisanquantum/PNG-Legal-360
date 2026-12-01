-- Applied by scripts/init-db.sh after `prisma migrate deploy`.
-- The app must connect as a NON-superuser, non-owner role: RLS is bypassed by
-- superusers and (unless FORCE is set) by table owners.
-- Run with: psql "$MIGRATE_DATABASE_URL" -v app_user=app_user -f prisma/sql/001_rls.sql

GRANT USAGE ON SCHEMA public TO :"app_user";
GRANT SELECT, INSERT, UPDATE, DELETE ON "Membership" TO :"app_user";
GRANT SELECT, INSERT ON "AuditLog" TO :"app_user"; -- no UPDATE/DELETE
GRANT SELECT, INSERT, UPDATE ON "Tenant", "User" TO :"app_user";
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO :"app_user";

-- Tenant context is set per transaction: SELECT set_config('app.tenant_id', $1, true)
CREATE OR REPLACE FUNCTION app_tenant() RETURNS uuid
LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('app.tenant_id', true), '')::uuid $$;

ALTER TABLE "Membership" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Membership" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "Membership";
CREATE POLICY tenant_isolation ON "Membership"
  USING ("tenantId" = app_tenant()) WITH CHECK ("tenantId" = app_tenant());

ALTER TABLE "AuditLog" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AuditLog" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "AuditLog";
CREATE POLICY tenant_isolation ON "AuditLog"
  USING ("tenantId" = app_tenant()) WITH CHECK ("tenantId" = app_tenant());

CREATE OR REPLACE FUNCTION audit_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'AuditLog is append-only'; END $$;

DROP TRIGGER IF EXISTS audit_no_update ON "AuditLog";
CREATE TRIGGER audit_no_update BEFORE UPDATE OR DELETE ON "AuditLog"
  FOR EACH ROW EXECUTE FUNCTION audit_immutable();

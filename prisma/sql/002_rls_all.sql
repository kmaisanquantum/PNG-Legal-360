-- Row-level security for every tenant-scoped table.
-- Applied after migrations by scripts/init-db.sh.
--
-- The API connects as a NON-superuser, non-owner role. RLS is therefore
-- enforced for it. Do not grant app_user ownership, SUPERUSER or BYPASSRLS.

SELECT set_config('app.app_user', :'app_user', false);

GRANT USAGE ON SCHEMA public TO :"app_user";

-- Global (non-tenant) tables used before a tenant context exists.
GRANT SELECT, INSERT, UPDATE ON "Tenant" TO :"app_user";
GRANT SELECT, INSERT, UPDATE ON "User" TO :"app_user";
GRANT SELECT, INSERT, UPDATE, DELETE ON "Session" TO :"app_user";
GRANT SELECT, INSERT, UPDATE, DELETE ON "PasswordResetToken" TO :"app_user";
GRANT SELECT, INSERT, UPDATE, DELETE ON "SubscriptionPlan" TO :"app_user";

-- Apply tenant isolation to every table that carries a tenantId column.
DO $$
DECLARE
  app_user text := current_setting('app.app_user');
  tbl record;
BEGIN
  FOR tbl IN
    SELECT c.table_name
    FROM information_schema.columns c
    JOIN information_schema.tables t
      ON t.table_schema = c.table_schema AND t.table_name = c.table_name
    WHERE c.table_schema = 'public'
      AND c.column_name = 'tenantId'
      AND c.table_name <> 'Session'
      AND t.table_type = 'BASE TABLE'
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO %I', tbl.table_name, app_user);
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl.table_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl.table_name);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', tbl.table_name);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING ("tenantId" = app_tenant()) WITH CHECK ("tenantId" = app_tenant())',
      tbl.table_name
    );
  END LOOP;
END $$;

-- Session is authentication infrastructure resolved before a tenant exists.
ALTER TABLE "Session" DISABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "Session";

GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO :"app_user";

-- ---------------------------------------------------------------------------
-- Append-only tables
-- ---------------------------------------------------------------------------

-- Audit log: no UPDATE or DELETE at all.
REVOKE UPDATE, DELETE ON "AuditLog" FROM :"app_user";

CREATE OR REPLACE FUNCTION audit_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'AuditLog is append-only';
END $$;

DROP TRIGGER IF EXISTS audit_no_update ON "AuditLog";
CREATE TRIGGER audit_no_update BEFORE UPDATE OR DELETE ON "AuditLog"
  FOR EACH ROW EXECUTE FUNCTION audit_immutable();

-- Trust ledger: financial fields are immutable. Approval/posting may only move
-- status metadata. Corrections must be reversing entries, never edits.
REVOKE UPDATE, DELETE ON "TrustLedgerEntry" FROM :"app_user";
-- Approval/posting may change status metadata only; financial columns stay frozen.
GRANT UPDATE ("status", "approvedBy", "approvedAt", "postedAt", "balanceAfterToea")
  ON "TrustLedgerEntry" TO :"app_user";

CREATE OR REPLACE FUNCTION trust_ledger_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'TrustLedgerEntry is append-only; use a reversing entry';
  END IF;
  IF NEW."tenantId" <> OLD."tenantId"
     OR NEW."trustAccountId" <> OLD."trustAccountId"
     OR NEW."clientId" <> OLD."clientId"
     OR NEW."matterId" IS DISTINCT FROM OLD."matterId"
     OR NEW."type" <> OLD."type"
     OR NEW."amountToea" <> OLD."amountToea"
     OR NEW."direction" <> OLD."direction"
     OR NEW."createdBy" IS DISTINCT FROM OLD."createdBy"
     OR NEW."reversesEntryId" IS DISTINCT FROM OLD."reversesEntryId" THEN
    RAISE EXCEPTION 'TrustLedgerEntry financial fields are immutable';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trust_ledger_no_mutate ON "TrustLedgerEntry";
CREATE TRIGGER trust_ledger_no_mutate BEFORE UPDATE OR DELETE ON "TrustLedgerEntry"
  FOR EACH ROW EXECUTE FUNCTION trust_ledger_immutable();

-- Maker-checker: the creator of a trust entry can never approve it.
CREATE OR REPLACE FUNCTION trust_maker_checker() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."status" IN ('APPROVED', 'POSTED') AND NEW."approvedBy" IS NOT NULL
     AND NEW."approvedBy" = NEW."createdBy" THEN
    RAISE EXCEPTION 'Trust entry creator cannot approve their own entry';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trust_maker_checker ON "TrustLedgerEntry";
CREATE TRIGGER trust_maker_checker BEFORE UPDATE ON "TrustLedgerEntry"
  FOR EACH ROW EXECUTE FUNCTION trust_maker_checker();

-- No negative client trust balance at posting time.
CREATE OR REPLACE FUNCTION trust_no_negative_balance() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  bal bigint;
BEGIN
  IF NEW."status" <> 'POSTED' OR OLD."status" = 'POSTED' THEN
    RETURN NEW;
  END IF;
  SELECT COALESCE(SUM("direction" * "amountToea"), 0) + NEW."direction" * NEW."amountToea" INTO bal
  FROM "TrustLedgerEntry"
  WHERE "tenantId" = NEW."tenantId"
    AND "clientId" = NEW."clientId"
    AND "status" = 'POSTED';
  IF bal < 0 THEN
    RAISE EXCEPTION 'Trust withdrawal would make client balance negative';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trust_no_negative_balance ON "TrustLedgerEntry";
CREATE TRIGGER trust_no_negative_balance BEFORE UPDATE ON "TrustLedgerEntry"
  FOR EACH ROW EXECUTE FUNCTION trust_no_negative_balance();

-- ---------------------------------------------------------------------------
-- Full-text search index for matter documents
-- ---------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS document_fts_idx ON "Document"
  USING GIN (to_tsvector('english', coalesce(name, '') || ' ' || coalesce("contentText", '')));

CREATE INDEX IF NOT EXISTS casefile_name_idx ON "CaseFile" ("tenantId", filename);

-- ---------------------------------------------------------------------------
-- API key lookup before a tenant context exists.
-- The key hash is unguessable and the function only returns the tenant id.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app_api_key_tenant(key_hash text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT "tenantId" FROM "ApiKey"
  WHERE "keyHash" = key_hash
    AND "revokedAt" IS NULL
    AND ("expiresAt" IS NULL OR "expiresAt" > now())
  LIMIT 1
$$;

REVOKE ALL ON FUNCTION app_api_key_tenant(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_api_key_tenant(text) TO :"app_user";

CREATE OR REPLACE FUNCTION app_payment_intent_tenant(p_ref text)
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT "tenantId" FROM "PaymentIntent" WHERE "reference" = p_ref LIMIT 1
$$;
REVOKE ALL ON FUNCTION app_payment_intent_tenant(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_payment_intent_tenant(text) TO :"app_user";

CREATE OR REPLACE FUNCTION app_signature_request_tenant(p_id uuid)
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT "tenantId" FROM "SignatureRequest" WHERE id = p_id LIMIT 1
$$;
REVOKE ALL ON FUNCTION app_signature_request_tenant(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_signature_request_tenant(uuid) TO :"app_user";

CREATE OR REPLACE FUNCTION app_impersonation_tenant(p_id uuid)
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT "tenantId" FROM "ImpersonationSession" WHERE id = p_id LIMIT 1
$$;
REVOKE ALL ON FUNCTION app_impersonation_tenant(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_impersonation_tenant(uuid) TO :"app_user";

-- Resolve a user's own memberships before a tenant context exists (login).
CREATE OR REPLACE FUNCTION app_user_memberships(uid uuid)
RETURNS TABLE ("tenantId" uuid, role "Role", active boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT "tenantId", role, active FROM "Membership" WHERE "userId" = uid AND active
$$;

REVOKE ALL ON FUNCTION app_user_memberships(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_user_memberships(uuid) TO :"app_user";

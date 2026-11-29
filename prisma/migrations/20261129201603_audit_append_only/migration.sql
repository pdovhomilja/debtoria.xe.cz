-- AlterTable
ALTER TABLE "AuditLog" ADD COLUMN     "actingForOrgId" TEXT,
ADD COLUMN     "dealVersionId" TEXT,
ADD COLUMN     "environment" "AppEnvironment",
ADD COLUMN     "identityVerificationId" TEXT,
ADD COLUMN     "reason" TEXT,
ADD COLUMN     "representationId" TEXT;

-- AuditLog is append-only (v1 spec §5): any UPDATE or DELETE raises.
-- TRUNCATE is not a row operation and stays possible (test harness).
CREATE FUNCTION "audit_log_append_only"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'AuditLog is append-only: % refused', TG_OP;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "AuditLog_append_only"
BEFORE UPDATE OR DELETE ON "AuditLog"
FOR EACH ROW EXECUTE FUNCTION "audit_log_append_only"();

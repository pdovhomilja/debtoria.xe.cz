-- C03: the mandate contract of a COLLECT handover, generated from the agreed deal version.
ALTER TYPE "DocumentType" ADD VALUE 'AGENCY_MANDATE';

-- The agency work screen and the collection flow authorise by CaseRight, never by Award (spec §5).
-- Legacy cases awarded by an admin get the AGENCY_MANDATE right their Award stood for.
INSERT INTO "CaseRight" ("id", "caseId", "orgId", "kind", "grantedAt")
SELECT gen_random_uuid()::text, a."caseId", ag."organizationId", 'AGENCY_MANDATE', a."awardedAt"
FROM "Award" a
JOIN "Agency" ag ON ag."id" = a."agencyId"
WHERE NOT EXISTS (
  SELECT 1 FROM "CaseRight" r
  WHERE r."caseId" = a."caseId" AND r."orgId" = ag."organizationId" AND r."kind" = 'AGENCY_MANDATE' AND r."revokedAt" IS NULL
);

-- B06: template registry (status, kind, required fields) and the two CS document types.
ALTER TYPE "DocumentType" ADD VALUE 'CLAIM_STATEMENT';
ALTER TYPE "DocumentType" ADD VALUE 'REMINDER';

CREATE TYPE "TemplateStatus" AS ENUM ('PLACEHOLDER', 'ATTORNEY_APPROVED');
CREATE TYPE "TemplateKind" AS ENUM ('WORKING_DRAFT', 'NOTICE', 'CONTRACT', 'STATEMENT');

-- No code has written DocumentTemplate rows so far; any old row becomes a PLACEHOLDER CONTRACT
-- (the strictest kind: production refuses it), then the default is dropped.
ALTER TABLE "DocumentTemplate"
  ADD COLUMN "status" "TemplateStatus" NOT NULL DEFAULT 'PLACEHOLDER',
  ADD COLUMN "kind" "TemplateKind" NOT NULL DEFAULT 'CONTRACT',
  ADD COLUMN "requiredFields" JSONB NOT NULL DEFAULT '[]';
ALTER TABLE "DocumentTemplate" ALTER COLUMN "kind" DROP DEFAULT;

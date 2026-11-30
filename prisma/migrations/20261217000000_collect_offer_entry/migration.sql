-- C01: a COLLECT offer keeps the card's balance at publishing and the owner's recorded instruction.
ALTER TABLE "Offer" ADD COLUMN "balance" DECIMAL(14,2),
ADD COLUMN "clientInstructionAt" TIMESTAMP(3);

-- D4 agency entry (spec §9, O8): the lawsuit working draft or a recorded client instruction; manual
-- agency check on. TEST rows: production refuses them until Pavel approves the values.
INSERT INTO "Config" ("id", "key", "environment", "status", "value", "updatedAt") VALUES
  (gen_random_uuid()::text, 'd4', 'sandbox', 'TEST', '{"minManageStage": "LAWSUIT_DRAFTED", "allowOnClientInstruction": true, "manualAgencyCheck": true}', now()),
  (gen_random_uuid()::text, 'd4', 'production', 'TEST', '{"minManageStage": "LAWSUIT_DRAFTED", "allowOnClientInstruction": true, "manualAgencyCheck": true}', now())
ON CONFLICT ("key", "environment") DO NOTHING;

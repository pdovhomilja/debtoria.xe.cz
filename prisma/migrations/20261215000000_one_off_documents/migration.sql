-- B13 (spec §13 O1/O2, D6): no schema change, only data. TEST values: production refuses them.

-- O1 + O2: FREE includes the reminder and the claim statement, every paid plan every SPRAVOVAT
-- document. Only plans still on the empty default are filled, so an edited plan stays as it is.
UPDATE "Plan" SET "includedDocTypes" = ARRAY['CLAIM_STATEMENT', 'REMINDER']
WHERE "code" = 'FREE' AND "includedDocTypes" = '{}';
UPDATE "Plan" SET "includedDocTypes" = ARRAY['CLAIM_STATEMENT', 'REMINDER', 'PRESUIT_DRAFT', 'LAWSUIT_DRAFT', 'EVIDENCE_LIST']
WHERE "code" <> 'FREE' AND "includedDocTypes" = '{}';

-- D6: one-off prices (excl. VAT) for the working drafts a plan does not include.
UPDATE "Config"
SET "value" = "value" || '{"documents": [{"docType": "PRESUIT_DRAFT", "price": "290.00", "currency": "CZK", "vatPct": "21.00"}, {"docType": "LAWSUIT_DRAFT", "price": "490.00", "currency": "CZK", "vatPct": "21.00"}, {"docType": "EVIDENCE_LIST", "price": "190.00", "currency": "CZK", "vatPct": "21.00"}]}'::jsonb,
    "updatedAt" = now()
WHERE "key" = 'd6' AND NOT ("value" ? 'documents');

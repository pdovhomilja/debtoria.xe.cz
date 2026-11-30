-- B12 (spec §9 D5/D6): no schema change, only config rows. TEST values: production refuses them
-- (SMS is off there anyway, spec §8 C8).

-- D5: a package unit is used when the SMS provider accepts the message.
INSERT INTO "Config" ("id", "key", "environment", "status", "value", "updatedAt") VALUES
  (gen_random_uuid()::text, 'd5', 'sandbox', 'TEST', '{"smsConsumeOn": "ACCEPTED", "debtorChannels": ["EMAIL"]}', now()),
  (gen_random_uuid()::text, 'd5', 'production', 'TEST', '{"smsConsumeOn": "ACCEPTED", "debtorChannels": ["EMAIL"]}', now())
ON CONFLICT ("key", "environment") DO NOTHING;

-- D6: the SMS package (10 units / 30 days, TEST price excl. VAT) joins the existing grace days.
UPDATE "Config"
SET "value" = "value" || '{"packages": [{"code": "SMS_10", "units": 10, "validDays": 30, "price": "250.00", "currency": "CZK", "vatPct": "21.00"}]}'::jsonb,
    "updatedAt" = now()
WHERE "key" = 'd6' AND NOT ("value" ? 'packages');

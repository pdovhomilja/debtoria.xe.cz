-- Panel module flags (A03). Sandbox: all sections on. Production: PRODAT off until the
-- attorney assesses the AML role (spec O16); TEST rows are refused in production anyway.
INSERT INTO "Config" ("id", "key", "environment", "status", "value", "updatedAt") VALUES
  (gen_random_uuid()::text, 'modules', 'sandbox', 'TEST', '{"manage": true, "collect": true, "sell": true}', now()),
  (gen_random_uuid()::text, 'modules', 'production', 'TEST', '{"manage": true, "collect": true, "sell": false}', now())
ON CONFLICT ("key", "environment") DO NOTHING;

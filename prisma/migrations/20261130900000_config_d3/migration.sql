-- D3 disclosure (A13, spec §9): a U1 assessment grant ends at most 14 days after it is given; the
-- parties are revealed at the U2 confirmation; the handover holds the listed documents only.
-- TEST rows: production refuses them until Pavel approves the values.
INSERT INTO "Config" ("id", "key", "environment", "status", "value", "updatedAt") VALUES
  (gen_random_uuid()::text, 'd3', 'sandbox', 'TEST', '{"u1MaxDays": 14, "revealPartiesAt": "U2_CONFIRMATION", "handoverPackage": "LISTED_DOCS_ONLY"}', now()),
  (gen_random_uuid()::text, 'd3', 'production', 'TEST', '{"u1MaxDays": 14, "revealPartiesAt": "U2_CONFIRMATION", "handoverPackage": "LISTED_DOCS_ONLY"}', now())
ON CONFLICT ("key", "environment") DO NOTHING;

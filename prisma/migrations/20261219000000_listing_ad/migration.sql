-- D01 (spec §9 D6, O10): no schema change, only data. TEST price (excl. VAT) of the paid listing ad
-- "Zvýraznit" on a SELL offer; production refuses TEST rows.
UPDATE "Config"
SET "value" = "value" || '{"listingAd": {"price": "290.00", "currency": "CZK", "vatPct": "21.00"}}'::jsonb,
    "updatedAt" = now()
WHERE "key" = 'd6' AND NOT ("value" ? 'listingAd');

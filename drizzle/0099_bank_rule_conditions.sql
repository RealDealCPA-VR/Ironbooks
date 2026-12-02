-- Bank rules: several text conditions per rule, joined by "all" or "any" (QuickBooks Online
-- allows the same five), so one rule can say "contains AMAZON and doesn't contain PRIME" or
-- "contains SHELL or contains CHEVRON".
--
--   more_conditions  the text conditions after the first one, as
--                    [{ "field": "description" | "payee" | "any",
--                       "operator": "contains" | "not_contains" | "starts_with" | "ends_with" | "equals" | "pattern",
--                       "value": "..." }]   (NULL = a single-condition rule)
--   condition_join   'all' (every text condition must hold) | 'any' (one is enough)
--
-- The first condition stays in match_field / match_operator / match_value, so every rule saved
-- before this migration keeps working unchanged. Money in / out, the amount range and the bank
-- account are not part of the join: they always have to fit.
ALTER TABLE "transaction_rules" ADD COLUMN IF NOT EXISTS "more_conditions" jsonb;
--> statement-breakpoint
ALTER TABLE "transaction_rules" ADD COLUMN IF NOT EXISTS "condition_join" varchar(10) DEFAULT 'all' NOT NULL;

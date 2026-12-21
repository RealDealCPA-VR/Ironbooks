-- Record locking for bank feed lines and reconciliations (as 0046 did for the transaction tables).
--
-- Each table gets an updated_at version (existing rows start at the upgrade time) and a
-- bka_version_* trigger that moves it forward on every UPDATE that does not set it, using 0046's
-- bka_touch_updated_at(). So any change (categorized, matched, unmatched, excluded, a statement
-- edited, an item cleared, finished, undone) makes a copy someone loaded earlier stale, and the
-- banking tools and routes can refuse a save made on top of it (lib/services/concurrency.ts).
ALTER TABLE "bank_transactions" ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now() NOT NULL;
--> statement-breakpoint
DROP TRIGGER IF EXISTS bka_version_bank_transactions ON "bank_transactions";
--> statement-breakpoint
CREATE TRIGGER bka_version_bank_transactions BEFORE UPDATE ON "bank_transactions" FOR EACH ROW EXECUTE FUNCTION bka_touch_updated_at();
--> statement-breakpoint
ALTER TABLE "reconciliations" ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now() NOT NULL;
--> statement-breakpoint
DROP TRIGGER IF EXISTS bka_version_reconciliations ON "reconciliations";
--> statement-breakpoint
CREATE TRIGGER bka_version_reconciliations BEFORE UPDATE ON "reconciliations" FOR EACH ROW EXECUTE FUNCTION bka_touch_updated_at();

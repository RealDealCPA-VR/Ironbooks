-- Record locking for expense reports (as 0046 did for transfers and expenses).
--
-- The table gets an updated_at version (existing reports start at the upgrade time) and the
-- bka_version_expense_reports trigger that moves it forward on every UPDATE that does not set it,
-- using 0046's bka_touch_updated_at(). So any change (edited, submitted, rejected, reimbursed,
-- voided) makes a copy someone loaded earlier stale, and Undo can refuse to roll back a report
-- that changed after the action it undoes (lib/services/concurrency.ts, lib/services/undo.ts).
ALTER TABLE "expense_reports" ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now() NOT NULL;
--> statement-breakpoint
DROP TRIGGER IF EXISTS bka_version_expense_reports ON "expense_reports";
--> statement-breakpoint
CREATE TRIGGER bka_version_expense_reports BEFORE UPDATE ON "expense_reports" FOR EACH ROW EXECUTE FUNCTION bka_touch_updated_at();

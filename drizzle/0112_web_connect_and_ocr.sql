-- Web Connect (.qbo/.ofx/.qfx) metadata + ending balances + OCR receipt fields (v1.9.1).
-- All columns are nullable so existing company files upgrade cleanly with zero data loss.
ALTER TABLE "bank_transactions" ADD COLUMN IF NOT EXISTS "check_number" varchar(100);
--> statement-breakpoint
ALTER TABLE "bank_transactions" ADD COLUMN IF NOT EXISTS "trn_type" varchar(32);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bank_transactions_fit_id_idx" ON "bank_transactions" ("company_id", "bank_account_id", "fit_id");
--> statement-breakpoint
ALTER TABLE "bank_accounts" ADD COLUMN IF NOT EXISTS "last_feed_balance" numeric(15, 2);
--> statement-breakpoint
ALTER TABLE "bank_accounts" ADD COLUMN IF NOT EXISTS "last_feed_balance_date" timestamp;
--> statement-breakpoint
ALTER TABLE "bank_accounts" ADD COLUMN IF NOT EXISTS "last_available_balance" numeric(15, 2);
--> statement-breakpoint
ALTER TABLE "bank_accounts" ADD COLUMN IF NOT EXISTS "last_available_balance_date" timestamp;
--> statement-breakpoint
ALTER TABLE "file_imports" ADD COLUMN IF NOT EXISTS "bank_account_id" uuid REFERENCES "bank_accounts"("id");
--> statement-breakpoint
ALTER TABLE "file_imports" ADD COLUMN IF NOT EXISTS "ledger_balance" numeric(15, 2);
--> statement-breakpoint
ALTER TABLE "file_imports" ADD COLUMN IF NOT EXISTS "ledger_balance_date" timestamp;
--> statement-breakpoint
ALTER TABLE "receipt_scans" ADD COLUMN IF NOT EXISTS "tip" numeric(15, 2);
--> statement-breakpoint
ALTER TABLE "receipt_scans" ADD COLUMN IF NOT EXISTS "due_date" varchar(10);
--> statement-breakpoint
ALTER TABLE "receipt_scans" ADD COLUMN IF NOT EXISTS "currency" varchar(3);
--> statement-breakpoint
ALTER TABLE "receipt_scans" ADD COLUMN IF NOT EXISTS "payment_method" varchar(40);
--> statement-breakpoint
ALTER TABLE "receipt_scans" ADD COLUMN IF NOT EXISTS "content_hash" varchar(64);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "receipt_scans_content_hash_idx" ON "receipt_scans" ("company_id", "content_hash");

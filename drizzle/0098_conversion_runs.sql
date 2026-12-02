-- Conversion Assistant: one row per completed QuickBooks conversion (lib/services/conversion).
-- Keeps the report card that was shown when the conversion finished (QuickBooks against
-- Ironbooks: Trial Balance line by line, A/R and A/P against the open invoices and bills, bank
-- and credit card balances, counts, anything skipped), so the proof stays part of the record,
-- with who reviewed it and when. The card holds account numbers and names, never ids, so it reads
-- the same after a backup is restored.
CREATE TABLE IF NOT EXISTS "conversion_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL REFERENCES "companies"("id"),
	"path" varchar(24) DEFAULT 'start-fresh' NOT NULL,
	"balances_as_of" varchar(10) NOT NULL,
	"matches" boolean DEFAULT false NOT NULL,
	"files" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"steps" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"card" jsonb NOT NULL,
	"signed_off_name" varchar(120),
	"signed_off_at" timestamp,
	"created_by" uuid REFERENCES "users"("id"),
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "conversion_runs_company_idx" ON "conversion_runs" ("company_id", "created_at");

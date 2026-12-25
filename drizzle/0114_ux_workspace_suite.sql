-- UX Workspace Suite (0114):
--   1. review_tickmarks: accountant review tickmarks & client Q&A on journal lines, entries, or report rows.
--   2. split_templates: reusable multi-line percent/fixed split templates per company.
--   3. companies.accent_color: optional per-company visual accent color for multi-company/firm workspace chrome.
CREATE TABLE IF NOT EXISTS "review_tickmarks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
	"entity_type" text NOT NULL,
	"entity_key" text NOT NULL,
	"status" text NOT NULL,
	"note" text,
	"client_question" text,
	"client_answer" text,
	"updated_by" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "review_tickmarks_company_entity_uq" ON "review_tickmarks" ("company_id", "entity_type", "entity_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "review_tickmarks_company_status_idx" ON "review_tickmarks" ("company_id", "status");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "split_templates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
	"name" text NOT NULL,
	"description" text,
	"mode" text DEFAULT 'percent' NOT NULL,
	"lines_json" text NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "split_templates_company_active_idx" ON "split_templates" ("company_id", "is_active");
--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN IF NOT EXISTS "accent_color" text;

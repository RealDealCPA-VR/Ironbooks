-- Units of measure on document lines (QuickBooks U/M sets: "2 Case" on an invoice line).
--
--   unit         the unit the line was entered in, as named in the item's U/M set
--                (NULL = the item's base unit)
--   unit_factor  base units in one of that unit, frozen when the line is saved
--                (NULL = 1, the base unit)
--
-- The line's quantity and rate stay in the unit it was entered in, so the amount is still exactly
-- quantity x rate as typed and the printed form says "2 Case". Stock moves use
-- quantity x unit_factor. The factor is kept on the line so a later edit of the U/M set cannot
-- rescale history, and an edit or void puts back exactly what the line moved. Every line saved
-- before this migration has neither, so it keeps meaning the base unit.
ALTER TABLE "estimate_lines" ADD COLUMN IF NOT EXISTS "unit" varchar(50);
--> statement-breakpoint
ALTER TABLE "estimate_lines" ADD COLUMN IF NOT EXISTS "unit_factor" numeric(18, 6);
--> statement-breakpoint
ALTER TABLE "invoice_lines" ADD COLUMN IF NOT EXISTS "unit" varchar(50);
--> statement-breakpoint
ALTER TABLE "invoice_lines" ADD COLUMN IF NOT EXISTS "unit_factor" numeric(18, 6);
--> statement-breakpoint
ALTER TABLE "sales_receipt_lines" ADD COLUMN IF NOT EXISTS "unit" varchar(50);
--> statement-breakpoint
ALTER TABLE "sales_receipt_lines" ADD COLUMN IF NOT EXISTS "unit_factor" numeric(18, 6);
--> statement-breakpoint
ALTER TABLE "credit_memo_lines" ADD COLUMN IF NOT EXISTS "unit" varchar(50);
--> statement-breakpoint
ALTER TABLE "credit_memo_lines" ADD COLUMN IF NOT EXISTS "unit_factor" numeric(18, 6);
--> statement-breakpoint
ALTER TABLE "sales_order_lines" ADD COLUMN IF NOT EXISTS "unit" varchar(50);
--> statement-breakpoint
ALTER TABLE "sales_order_lines" ADD COLUMN IF NOT EXISTS "unit_factor" numeric(18, 6);
--> statement-breakpoint
ALTER TABLE "purchase_order_lines" ADD COLUMN IF NOT EXISTS "unit" varchar(50);
--> statement-breakpoint
ALTER TABLE "purchase_order_lines" ADD COLUMN IF NOT EXISTS "unit_factor" numeric(18, 6);
--> statement-breakpoint
ALTER TABLE "bill_lines" ADD COLUMN IF NOT EXISTS "unit" varchar(50);
--> statement-breakpoint
ALTER TABLE "bill_lines" ADD COLUMN IF NOT EXISTS "unit_factor" numeric(18, 6);
--> statement-breakpoint
ALTER TABLE "item_receipt_lines" ADD COLUMN IF NOT EXISTS "unit" varchar(50);
--> statement-breakpoint
ALTER TABLE "item_receipt_lines" ADD COLUMN IF NOT EXISTS "unit_factor" numeric(18, 6);
--> statement-breakpoint
ALTER TABLE "vendor_credit_lines" ADD COLUMN IF NOT EXISTS "unit" varchar(50);
--> statement-breakpoint
ALTER TABLE "vendor_credit_lines" ADD COLUMN IF NOT EXISTS "unit_factor" numeric(18, 6);
--> statement-breakpoint
ALTER TABLE "expense_lines" ADD COLUMN IF NOT EXISTS "unit" varchar(50);
--> statement-breakpoint
ALTER TABLE "expense_lines" ADD COLUMN IF NOT EXISTS "unit_factor" numeric(18, 6);

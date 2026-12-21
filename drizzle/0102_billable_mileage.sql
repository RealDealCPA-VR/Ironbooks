-- Billable mileage on invoices (QuickBooks Enter Vehicle Mileage > Billable, then
-- Add Time/Costs > Mileage on the invoice).
--
--   item_id            the item the trip is billed as; its sales price per mile and income
--                      account price the invoice line (NULL = not chosen yet)
--   billed_invoice_id  the invoice that billed the trip (NULL = not billed); set when the trip is
--                      added to an invoice and cleared when that invoice drops the line or is voided
--
-- Existing trips keep their billable flag and start unbilled.
ALTER TABLE "mileage_logs" ADD COLUMN IF NOT EXISTS "item_id" uuid REFERENCES "items"("id");
--> statement-breakpoint
ALTER TABLE "mileage_logs" ADD COLUMN IF NOT EXISTS "billed_invoice_id" uuid REFERENCES "invoices"("id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mileage_logs_billable_idx" ON "mileage_logs" ("company_id", "customer_id") WHERE "billable" = true AND "billed_invoice_id" IS NULL;

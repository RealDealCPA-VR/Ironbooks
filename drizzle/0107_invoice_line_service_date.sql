-- An invoice line records the day its service was done (the form template's Serviced column).
-- A timestamp like every other document date in the schema. Existing lines have none (NULL).
ALTER TABLE "invoice_lines" ADD COLUMN IF NOT EXISTS "service_date" timestamp;

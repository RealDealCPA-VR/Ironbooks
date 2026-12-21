-- A credit memo records the customer's P.O. number (the form template's P.O. Number field), as an
-- invoice already does. Existing credit memos have none (NULL).
ALTER TABLE "credit_memos" ADD COLUMN IF NOT EXISTS "po_number" varchar(100);

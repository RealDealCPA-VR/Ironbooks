-- A purchase order records how the vendor ships and the F.O.B. point (the form template's Ship Via
-- and F.O.B. fields), as an invoice already does. Existing orders have neither (NULL).
ALTER TABLE "purchase_orders" ADD COLUMN IF NOT EXISTS "ship_via" varchar(100);
--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD COLUMN IF NOT EXISTS "fob" varchar(100);

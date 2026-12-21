-- A sales tax agency can be made inactive: it leaves the agency pick-lists but keeps its history
-- (tax items, payments, adjustments). Every existing agency stays active.
ALTER TABLE "tax_agencies" ADD COLUMN IF NOT EXISTS "is_active" boolean DEFAULT true NOT NULL;

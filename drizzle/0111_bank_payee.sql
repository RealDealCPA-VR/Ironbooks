-- A bank rule that renames the payee used to write over the bank's own payee on the staged line
-- for good (lib/services/import.ts at import, lib/services/rules.ts applyRulesToAccount on lines
-- already staged), so the bank's text was lost and later rules that match on the payee saw only
-- the new name (REVIEW-TODO B7). The payee exactly as the bank file gave it is kept here; rules
-- match on it as well as on payee (lib/bankRules/core.ts), and payee stays what the person sees
-- and posts. Lines staged before this have NULL: their payee may already be a rule's name, so
-- there is nothing to copy back.
ALTER TABLE "bank_transactions" ADD COLUMN IF NOT EXISTS "bank_payee" varchar(255);

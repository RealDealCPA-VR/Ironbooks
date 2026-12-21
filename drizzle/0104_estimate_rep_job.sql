-- An estimate records its sales rep and job (the form template's Rep and Project fields), as an
-- invoice already does. Both are copied to the invoice made from the estimate, so the rep gets
-- the commission and the job the income. Existing estimates have neither (NULL).
ALTER TABLE "estimates" ADD COLUMN IF NOT EXISTS "sales_rep_id" uuid REFERENCES "sales_reps"("id");
--> statement-breakpoint
ALTER TABLE "estimates" ADD COLUMN IF NOT EXISTS "job_id" uuid REFERENCES "jobs"("id");

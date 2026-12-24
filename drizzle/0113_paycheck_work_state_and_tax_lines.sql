-- E1-1: store each paycheck's work state at the time the check was run so W-2, W-3,
-- Form 940 Schedule A and the state wage worksheet reflect where wages were actually
-- earned even after an employee moves or works in multiple states in one year.
-- T04-3: renumber stored Form 1120-S "Other deductions" mappings from line 19 to line 20.
ALTER TABLE "paychecks" ADD COLUMN IF NOT EXISTS "work_state" varchar(2);
--> statement-breakpoint
UPDATE "paychecks" p
SET "work_state" = upper(sub.st)
FROM (
  SELECT DISTINCT ON (pl.paycheck_id)
    pl.paycheck_id,
    (regexp_match(pl.name, '\(([A-Za-z]{2})\)\s*$'))[1] AS st
  FROM "paycheck_lines" pl
  WHERE (
    pl.tax_tracking IN ('state_withholding', 'sdi', 'sui')
    OR pl.name ~* '^State\s+(Withholding|Income\s+Tax|Tax|Disability|Unemployment)\s*\([A-Za-z]{2}\)\s*$'
  )
    AND pl.name ~ '\([A-Za-z]{2}\)\s*$'
    AND upper((regexp_match(pl.name, '\(([A-Za-z]{2})\)\s*$'))[1]) IN (
      'AK','AL','AR','AZ','CA','CO','CT','DC','DE','FL','GA','HI','IA','ID','IL','IN',
      'KS','KY','LA','MA','MD','ME','MI','MN','MO','MS','MT','NC','ND','NE','NH','NJ',
      'NM','NV','NY','OH','OK','OR','PA','RI','SC','SD','TN','TX','UT','VA','VT','WA',
      'WI','WV','WY'
    )
  ORDER BY pl.paycheck_id,
    CASE WHEN pl.tax_tracking = 'state_withholding' OR pl.name ~* '^State\s+(Withholding|Income)' THEN 0 ELSE 1 END,
    pl.id
) sub
WHERE p.id = sub.paycheck_id AND p.work_state IS NULL;
--> statement-breakpoint
UPDATE "accounts" SET "tax_line" = '1120S:20' WHERE "tax_line" = '1120S:19';

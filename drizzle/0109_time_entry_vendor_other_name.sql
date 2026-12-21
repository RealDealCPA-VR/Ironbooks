-- Time can be recorded for a vendor (a subcontractor) or an other name, not only for an employee,
-- as QuickBooks' timesheet Name field allows. The billing rate level assigned to that vendor or
-- other name (Lists > Billing Rate Levels) then prices the billable hours. A time entry names at
-- most one of employee_id / vendor_id / other_name_id (lib/services/timeTracking.ts checks it).
-- Payroll keeps reading employee time only. Existing entries keep their employee and have
-- neither new column (NULL).
ALTER TABLE "time_entries" ADD COLUMN IF NOT EXISTS "vendor_id" uuid REFERENCES "vendors"("id");
--> statement-breakpoint
ALTER TABLE "time_entries" ADD COLUMN IF NOT EXISTS "other_name_id" uuid REFERENCES "other_names"("id");

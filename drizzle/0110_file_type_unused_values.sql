-- file_imports.file_type: drop the values 'qbx' and 'iif', which no version of Ironbooks ever
-- stored (lib/services/import.ts maps every bank file to 'qbo', 'ofx' or 'csv', and has since the
-- first release). Postgres cannot drop a value from an enum, so the type is rebuilt;
-- file_imports.file_type is its only user. The CASE only guards a file edited outside the app:
-- a value the new type does not have is kept as 'csv' instead of failing the upgrade.
ALTER TYPE "public"."file_type" RENAME TO "file_type_old";
--> statement-breakpoint
CREATE TYPE "public"."file_type" AS ENUM('qbo', 'ofx', 'csv');
--> statement-breakpoint
ALTER TABLE "file_imports" ALTER COLUMN "file_type" TYPE "public"."file_type" USING (CASE WHEN "file_type"::text IN ('qbo', 'ofx', 'csv') THEN "file_type"::text ELSE 'csv' END)::"public"."file_type";
--> statement-breakpoint
DROP TYPE "public"."file_type_old";

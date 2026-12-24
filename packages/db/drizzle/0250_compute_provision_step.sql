ALTER TABLE "compute_destination" ADD COLUMN "provision_step" text;
--> statement-breakpoint
UPDATE "compute_destination" SET "provision_step" = 'rolling_back'
WHERE "provider" = 'aws' AND "action" = 'create' AND "state" = 'failed'
  AND "error" LIKE 'AWS stack is ROLLBACK%';

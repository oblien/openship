ALTER TABLE "management_billing"
  ADD COLUMN "trial_owner_id" text UNIQUE,
  ADD COLUMN "trial_ends_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "cloud_customer_email" DROP CONSTRAINT "cloud_customer_email_kind",
  ADD CONSTRAINT "cloud_customer_email_kind"
  CHECK ("kind" IN ('signup', 'purchase', 'invoice', 'cancellation', 'manage_trial'));

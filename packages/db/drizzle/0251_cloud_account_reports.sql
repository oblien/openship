ALTER TABLE "compute_destination" ADD COLUMN "registered_server_id" text, ADD COLUMN "source_credential_id" text;
--> statement-breakpoint
UPDATE "compute_destination" SET "registered_server_id" = "server_id", "source_credential_id" = "credential_id";
--> statement-breakpoint
CREATE TABLE "provider_billing_report" (
  "organization_id" text NOT NULL REFERENCES "organization"("id") ON DELETE CASCADE,
  "provider" text NOT NULL,
  "scope" text NOT NULL,
  "month" text NOT NULL,
  "account_name" text NOT NULL,
  "data" jsonb NOT NULL,
  "imported_at" timestamp NOT NULL,
  PRIMARY KEY ("organization_id", "month", "provider", "scope")
);

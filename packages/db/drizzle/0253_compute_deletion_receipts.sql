-- Deleted jobs retain OpenShip references for idempotency, audit and billing attribution.
ALTER TABLE "compute_destination"
  ALTER COLUMN "account" DROP NOT NULL,
  ALTER COLUMN "name" DROP NOT NULL,
  ALTER COLUMN "spec" DROP NOT NULL;
--> statement-breakpoint
UPDATE "compute_destination" SET
  "account" = NULL, "name" = NULL, "spec" = NULL, "resource_id" = NULL,
  "provision_step" = NULL, "attempts" = 0,
  "public_key" = NULL, "private_key_enc" = NULL, "payload_enc" = NULL,
  "url" = NULL, "domains" = '[]'::jsonb, "error" = NULL
WHERE "state" = 'deleted';
--> statement-breakpoint
ALTER TABLE "compute_destination" ADD CONSTRAINT "compute_config_lifecycle" CHECK (
  ("state" = 'deleted' AND "spec" IS NULL AND "account" IS NULL AND "resource_id" IS NULL AND "name" IS NULL)
  OR ("state" <> 'deleted' AND "spec" IS NOT NULL AND "account" IS NOT NULL AND "name" IS NOT NULL)
);

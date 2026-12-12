ALTER TABLE "backup_destination"
  ADD COLUMN "managed_provider" text,
  ADD COLUMN "managed_credential_id" text REFERENCES "credential"("id"),
  ADD CONSTRAINT "backup_managed_storage" CHECK (
    ("managed_provider" IS NULL AND "managed_credential_id" IS NULL) OR
    ("managed_provider" IS NOT NULL AND "managed_credential_id" IS NOT NULL
     AND "kind" = 's3_compatible' AND "bucket" IS NOT NULL AND "region" IS NOT NULL
     AND "access_key_id_enc" IS NULL AND "secret_access_key_enc" IS NULL)
  );
--> statement-breakpoint
CREATE UNIQUE INDEX "uq_backup_managed_connection_region"
  ON "backup_destination" ("organization_id", "managed_credential_id", "region")
  WHERE "deleted_at" IS NULL AND "managed_credential_id" IS NOT NULL;

ALTER TABLE "project" ADD COLUMN "provider_import" jsonb;
--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "import_credential_id" text GENERATED ALWAYS AS (provider_import->>'credentialId') STORED;
--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_import_owner_fk" FOREIGN KEY ("organization_id","import_credential_id") REFERENCES "credential"("organization_id","id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_import_target_check" CHECK (
  provider_import IS NULL OR (import_credential_id IS NOT NULL AND provider_import->>'identity' IS NOT NULL
  AND aws_release IS NULL AND cloudflare_release IS NULL AND server_id IS NULL
  AND workspace_id IS NULL AND cluster_id IS NULL AND active_deployment_id IS NULL AND NOT auto_deploy)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "uq_project_provider_import" ON "project" ("organization_id", (provider_import->>'identity')) WHERE provider_import IS NOT NULL AND deleted_at IS NULL;

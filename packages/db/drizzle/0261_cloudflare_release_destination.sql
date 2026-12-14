ALTER TABLE "project" ADD COLUMN "cloudflare_release" jsonb;
--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "cloudflare_credential_id" text
  GENERATED ALWAYS AS ("cloudflare_release"->>'credentialId') STORED REFERENCES "credential" ("id");
--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_cloudflare_target_check"
  CHECK ("cloudflare_release" IS NULL OR (
    "cloudflare_credential_id" IS NOT NULL AND "aws_release" IS NULL AND "server_id" IS NULL
    AND "workspace_id" IS NULL AND "cluster_id" IS NULL
  ));

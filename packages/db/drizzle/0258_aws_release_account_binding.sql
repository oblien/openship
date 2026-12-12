-- Some installations already received both constraints in a later copy of 0255.
ALTER TABLE "project" ADD COLUMN IF NOT EXISTS "aws_credential_id" text
  GENERATED ALWAYS AS ("aws_release"->>'credentialId') STORED REFERENCES "credential" ("id");
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'project'::regclass AND conname = 'project_aws_target_check'
  ) THEN
    ALTER TABLE "project" ADD CONSTRAINT "project_aws_target_check"
      CHECK ("aws_release" IS NULL OR (
        "aws_credential_id" IS NOT NULL AND "server_id" IS NULL AND "workspace_id" IS NULL AND "cluster_id" IS NULL
      ));
  END IF;
END $$;

ALTER TABLE "env_var" ADD COLUMN "external_secret" jsonb;
--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN "external_secret_pins" jsonb;

ALTER TABLE "compute_destination" DROP CONSTRAINT "compute_provider_check";
--> statement-breakpoint
ALTER TABLE "compute_destination" ADD CONSTRAINT "compute_provider_check" CHECK ("provider" IN ('aws','azure','cloudflare','gcp'));

-- GitHub can hand a registration another queued job. That session no longer
-- holds its original demand, so it must not block a replacement.
DROP INDEX IF EXISTS "action_runner_session_demand_unique";
--> statement-breakpoint
CREATE UNIQUE INDEX "action_runner_session_demand_unique" ON "action_runner_session" ("organization_id", "demand_job_id")
WHERE "cleaned_at" IS NULL AND ("admission_id" IS NULL OR "admitted_job_id" = "demand_job_id");

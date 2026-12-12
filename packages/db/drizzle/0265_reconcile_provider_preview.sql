-- Deployments from the provider preview shared timestamps with 0245 and
-- 0246 on main. Drizzle skips earlier timestamps on upgrade. Restore the
-- skipped DDL and queue pending cleanup only on those databases.
DO $upgrade$
BEGIN
  IF to_regclass('public.deployment_registry_cleanup') IS NULL THEN
    CREATE TABLE deployment_registry_cleanup (
      deployment_id text PRIMARY KEY REFERENCES deployment(id) ON DELETE CASCADE,
      project_id text NOT NULL REFERENCES project(id) ON DELETE CASCADE,
      next_check timestamp NOT NULL DEFAULT now()
    );
    CREATE INDEX deployment_registry_cleanup_due ON deployment_registry_cleanup(project_id, next_check);
    CREATE INDEX deployment_registry_digest ON deployment (split_part(image_ref, '@', 2)) WHERE strpos(image_ref, '@') > 0;
    CREATE INDEX service_deployment_registry_digest ON service_deployment (split_part(image_digest, '@', 2)) WHERE strpos(image_digest, '@') > 0;
    CREATE INDEX service_deployment_registry_ref ON service_deployment (split_part(image_ref, '@', 2)) WHERE strpos(image_ref, '@') > 0;
    -- Queue only release records with registry evidence. Never mark a purged release restorable.
    INSERT INTO deployment_registry_cleanup (deployment_id, project_id)
    SELECT d.id, d.project_id FROM deployment d
    WHERE d.status IN ('ready', 'partial_failure') AND d.artifact_retained_at IS NULL AND NOT d.pinned
    AND (d.image_ref ~ '@sha256:[a-f0-9]{64}$' OR EXISTS (
      SELECT 1 FROM service_deployment s WHERE s.deployment_id = d.id
      AND (s.image_ref ~ '@sha256:[a-f0-9]{64}$' OR s.image_digest ~ '@sha256:[a-f0-9]{64}$')
    ));
  END IF;
END
$upgrade$;
--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN IF NOT EXISTS "runtime_install_command" text;
--> statement-breakpoint
ALTER TABLE "service" ADD COLUMN IF NOT EXISTS "runtime_install_command" text;

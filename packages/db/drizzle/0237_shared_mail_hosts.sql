-- The first mail preview stored the engine identity without its hostname.
-- 0236 uses CREATE TABLE IF NOT EXISTS and can therefore retain that table.
ALTER TABLE managed_mail_service ADD COLUMN IF NOT EXISTS hostname text;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM managed_mail_service WHERE hostname IS NULL) THEN
    RAISE EXCEPTION 'Legacy mail assignments need verified hostnames. Add a text hostname column to managed_mail_service if missing and fill it from the assigned mail engine configuration before restarting.';
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE managed_mail_host (
  engine text PRIMARY KEY, hostname text NOT NULL UNIQUE, shared boolean NOT NULL,
  CONSTRAINT managed_mail_host_identity UNIQUE (engine, hostname, shared)
);
--> statement-breakpoint
INSERT INTO managed_mail_host SELECT engine, hostname, false FROM managed_mail_service;
--> statement-breakpoint
ALTER TABLE managed_mail_service
  DROP CONSTRAINT managed_mail_service_engine_key,
  DROP CONSTRAINT IF EXISTS managed_mail_service_hostname_key,
  DROP CONSTRAINT managed_mail_service_organization_id_fkey,
  ALTER COLUMN organization_id DROP NOT NULL,
  ADD CONSTRAINT managed_mail_service_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES organization(id) ON DELETE SET NULL,
  ALTER COLUMN engine DROP NOT NULL,
  ALTER COLUMN hostname DROP NOT NULL,
  ADD COLUMN shared boolean NOT NULL DEFAULT false,
  ADD COLUMN provisioning boolean NOT NULL DEFAULT false,
  ADD COLUMN cloud_server_id text UNIQUE;
--> statement-breakpoint
ALTER TABLE managed_mail_service ADD CONSTRAINT managed_mail_service_host FOREIGN KEY (engine, hostname, shared)
  REFERENCES managed_mail_host (engine, hostname, shared);
--> statement-breakpoint
ALTER TABLE managed_mail_service ADD CONSTRAINT managed_mail_shared_placement CHECK (NOT shared OR placement = 'standard'),
  ADD CONSTRAINT managed_mail_assignment CHECK ((engine IS NOT NULL AND hostname IS NOT NULL) OR
    (engine IS NULL AND hostname IS NULL AND provisioning AND cloud_server_id IS NOT NULL AND placement = 'dedicated'));
--> statement-breakpoint
CREATE UNIQUE INDEX managed_mail_private_engine ON managed_mail_service (engine) WHERE NOT shared;

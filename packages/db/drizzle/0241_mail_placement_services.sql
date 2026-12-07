CREATE UNIQUE INDEX managed_mail_placement_service ON managed_mail_service (organization_id, placement) WHERE billing_namespace IS NULL;
--> statement-breakpoint
DROP INDEX managed_mail_default_service;

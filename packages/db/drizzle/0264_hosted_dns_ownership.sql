-- Early installations of 0261 used a four-column key. The receipt upsert
-- targets the workspace as well. Keep existing records and both foreign keys.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'hosted_dns_record'::regclass AND contype = 'p'
      AND conname = 'hosted_dns_record_pkey' AND cardinality(conkey) = 4
  ) THEN
    ALTER TABLE hosted_dns_record
      DROP CONSTRAINT hosted_dns_record_pkey,
      ADD PRIMARY KEY (organization_id, project_id, hostname, credential_id, zone_id);
  END IF;
END $$;
--> statement-breakpoint
-- Older failures contained the driver's SQL and bound parameters. Do not
-- restart or approve a DNS mutation during migration.
UPDATE deployment
SET meta = jsonb_set(meta, '{awsPublication,domainSetup,detail}',
  to_jsonb('OpenShip could not save the DNS record. Retry routing to check the record and finish connecting this domain.'::text))
WHERE meta #>> '{awsPublication,domainSetup,detail}' ILIKE '%failed query:%';

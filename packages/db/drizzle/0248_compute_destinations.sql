-- A preview build already created this table at the timestamp of 0246.
DO $upgrade$
BEGIN
  IF to_regclass('public.compute_destination') IS NULL THEN
    CREATE UNIQUE INDEX servers_id_org_unique ON servers(id, organization_id);
    CREATE TABLE "compute_destination" (
      "id" text PRIMARY KEY, "organization_id" text NOT NULL REFERENCES organization(id) ON DELETE CASCADE, "credential_id" text,
      "provider" text NOT NULL, "account" text NOT NULL, "name" text NOT NULL,
      "request_id" text NOT NULL, "request_hash" text NOT NULL, "spec" jsonb NOT NULL,
      "state" text NOT NULL, "action" text NOT NULL, "revision" integer NOT NULL DEFAULT 1,
      "server_id" text, "resource_id" text,
      "public_key" text, "payload_enc" text, "url" text, "domains" jsonb NOT NULL DEFAULT '[]'::jsonb, "private_key_enc" text, "attempts" integer NOT NULL DEFAULT 0,
      "retry_at" timestamp NOT NULL DEFAULT now(), "error" text,
      "created_at" timestamp NOT NULL DEFAULT now(), "updated_at" timestamp NOT NULL DEFAULT now(),
      CONSTRAINT compute_host_owner FOREIGN KEY (server_id, organization_id) REFERENCES servers(id, organization_id) ON DELETE RESTRICT,
      CONSTRAINT compute_credential_owner FOREIGN KEY (organization_id, credential_id) REFERENCES credential(organization_id, id) ON DELETE RESTRICT,
      CONSTRAINT compute_live_credential CHECK (state = 'deleted' OR credential_id IS NOT NULL),
      CONSTRAINT compute_provider_check CHECK (provider IN ('aws','azure','cloudflare')),
      CONSTRAINT compute_state_check CHECK (state IN ('creating','ready','resizing','publishing','routing','deleting','deleted','failed')),
      CONSTRAINT compute_action_check CHECK (action IN ('create','resize','publish','route','delete'))
    );
    CREATE UNIQUE INDEX compute_org_request ON compute_destination(organization_id, request_id);
    CREATE UNIQUE INDEX compute_bound_host ON compute_destination(server_id);
    CREATE UNIQUE INDEX compute_external_resource ON compute_destination(provider, account, resource_id);
    CREATE INDEX compute_destination_recovery ON compute_destination(state, retry_at);

    CREATE FUNCTION openship_require_compute_cleanup() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF OLD.state <> 'deleted' THEN
        RAISE EXCEPTION 'Remove active compute destinations before deleting an organization' USING ERRCODE = '23503';
      END IF;
      RETURN OLD;
    END;
    $$;
    CREATE TRIGGER compute_require_provider_cleanup BEFORE DELETE ON compute_destination
    FOR EACH ROW EXECUTE FUNCTION openship_require_compute_cleanup();
  END IF;
END
$upgrade$;

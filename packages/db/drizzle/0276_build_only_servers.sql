ALTER TABLE "servers" DROP CONSTRAINT "servers_purpose_check",
  ADD CONSTRAINT "servers_purpose_check" CHECK ("purpose" IN ('deployment', 'migration_source', 'build_only')),
  ADD CONSTRAINT "servers_build_only_check" CHECK (
  "purpose" <> 'build_only' OR (
    "organization_id" IS NOT NULL AND "workspace_id" IS NULL AND NOT "is_local"
    AND "source_machine" IS NULL AND "oblien_credential_id" IS NULL AND "mail_installer_binding" IS NULL
    AND nullif(btrim("ssh_host"), '') IS NOT NULL AND nullif(btrim("ssh_host_key"), '') IS NOT NULL
    AND lower(btrim("ssh_host", ' [].')) !~ '^(localhost|.*[.]localhost|127([.]|$)|0[.]0[.]0[.]0$|::1?$|::ffff:127[.])'
    AND "ssh_port" IS NOT NULL AND "ssh_port" BETWEEN 1 AND 65535
    AND nullif(btrim("ssh_user"), '') IS NOT NULL AND "ssh_transport" = 'direct'
    AND "ssh_key_path" IS NULL AND "ssh_jump_host" IS NULL AND "ssh_args" IS NULL
    AND "ssh_auth_method" IS NOT NULL
    AND (("ssh_auth_method" = 'password' AND nullif("ssh_password", '') IS NOT NULL AND "ssh_private_key" IS NULL)
      OR ("ssh_auth_method" = 'key' AND nullif("ssh_private_key", '') IS NOT NULL AND "ssh_password" IS NULL))
  )
);
--> statement-breakpoint
-- A project move may rebind its own project and restore the saved source. The
-- transaction must name that run explicitly; ordinary project edits retain the
-- managed-server ownership guard, even while a migration is in progress.
CREATE OR REPLACE FUNCTION "openship_project_server_owner"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE owner_workspace text; owner_org text; server_purpose text;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."workspace_id" IS NOT NULL AND
    (NEW."server_id" IS DISTINCT FROM OLD."server_id" OR NEW."organization_id" IS DISTINCT FROM OLD."organization_id") THEN
    IF NEW."organization_id" IS DISTINCT FROM OLD."organization_id" OR NOT EXISTS (
      SELECT 1 FROM "docker_migration_run" m
      WHERE m."id" = current_setting('openship.migration_id', true)
        AND m."organization_id" = OLD."organization_id" AND m."project_id" = OLD."id"
        AND m."mode" = 'project_move' AND m."finished_at" IS NULL
        AND m."recovery" #>> '{sourceProject,serverId}' = m."source_server_id"
        AND (
          (m."status" = 'adopting' AND OLD."server_id" = m."source_server_id" AND NEW."server_id" = m."target_server_id")
          OR (m."status" IN ('adopting', 'moving_data', 'deploying', 'verifying', 'awaiting_cutover', 'partial')
            AND OLD."server_id" = m."target_server_id" AND NEW."server_id" = m."source_server_id")
        )
    ) THEN
      RAISE EXCEPTION 'Moving a managed project requires an explicit migration';
    END IF;
  END IF;
  IF NEW."server_id" IS NOT NULL THEN
    SELECT "workspace_id", "organization_id", "purpose" INTO owner_workspace, owner_org, server_purpose
    FROM "servers" WHERE "id" = NEW."server_id" FOR SHARE;
  END IF;
  IF server_purpose = 'migration_source' THEN
    RAISE EXCEPTION 'A migration source cannot be a project destination';
  END IF;
  IF server_purpose = 'build_only' THEN
    RAISE EXCEPTION 'A build-only server cannot be a project destination';
  END IF;
  IF owner_workspace IS NOT NULL THEN
    IF NEW."organization_id" IS DISTINCT FROM owner_org OR
      (NEW."workspace_id" IS NOT NULL AND NEW."workspace_id" IS DISTINCT FROM owner_workspace) THEN
      RAISE EXCEPTION 'Project and managed server have different owners';
    END IF;
    NEW."workspace_id" := owner_workspace;
  ELSIF NEW."workspace_id" IS NOT NULL THEN
    RAISE EXCEPTION 'A Cloud project requires its workspace managed server';
  END IF;
  RETURN NEW;
END;
$$;

--> statement-breakpoint
CREATE FUNCTION openship_check_build_role() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.purpose IS DISTINCT FROM OLD.purpose AND
    (OLD.purpose <> 'deployment' OR NEW.purpose <> 'build_only' OR
     EXISTS (SELECT 1 FROM project WHERE server_id = NEW.id)) THEN
    RAISE EXCEPTION 'Invalid or occupied server role transition';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER check_build_role BEFORE UPDATE OF purpose ON servers
FOR EACH ROW WHEN (OLD.purpose = 'build_only' OR NEW.purpose = 'build_only')
EXECUTE FUNCTION openship_check_build_role();
--> statement-breakpoint
-- Serialize new workload references with the row lock taken during conversion.
-- An FK alone still accepts the same server id after its purpose changes.
CREATE FUNCTION openship_check_server_binding() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE targets text[];
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'job' THEN
      targets := ARRAY(SELECT jsonb_array_elements_text(NEW.action_config->'serverIds'))
        || ARRAY[NEW.action_config->>'serverId'];
    WHEN 'job_run' THEN
      IF NEW.finished_at IS NOT NULL THEN RETURN NEW; END IF;
      targets := array_append(NEW.server_ids, NEW.server_id);
    WHEN 'terminal_sessions' THEN
      IF NEW.ended_at IS NOT NULL THEN RETURN NEW; END IF;
      targets := ARRAY[NEW.server_id];
    WHEN 'user_settings' THEN targets := ARRAY[NEW.default_server_id];
    WHEN 'deployment' THEN
      IF NEW.status IN ('failed', 'cancelled', 'rejected', 'action_required', 'no_changes') THEN RETURN NEW; END IF;
      targets := ARRAY[NEW.meta->>'serverId'];
    WHEN 'docker_migration_run' THEN
      IF NEW.finished_at IS NOT NULL THEN RETURN NEW; END IF;
      targets := ARRAY[NEW.source_server_id, NEW.target_server_id];
    ELSE targets := ARRAY[NEW.server_id];
  END CASE;
  -- Lock by identity first. Filtering on purpose before locking would miss a
  -- conversion that commits while this statement is waiting.
  PERFORM 1 FROM servers WHERE id = ANY(targets) ORDER BY id FOR SHARE;
  IF EXISTS (SELECT FROM servers WHERE id = ANY(targets) AND purpose = 'build_only') THEN
    RAISE EXCEPTION 'A build-only server cannot host workloads';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY[
    'mail_servers', 'mail_tenant_access', 'server_tunnels', 'network_member', 'server_network_attachment',
    'managed_network_claim', 'compute_cluster_member', 'action_runner', 'backup_destination',
    'compute_destination', 'ingress_connection', 'server_github_auth', 'github_deploy_key',
    'assistant_agent', 'assistant_connection', 'assistant_conversation', 'chat_app_connection', 'terminal_sessions'
  ] LOOP
    EXECUTE format('CREATE TRIGGER reject_build_server BEFORE INSERT OR UPDATE OF server_id ON %I
      FOR EACH ROW EXECUTE FUNCTION openship_check_server_binding()', relation);
  END LOOP;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER reject_build_server BEFORE INSERT OR UPDATE OF default_server_id ON user_settings
FOR EACH ROW EXECUTE FUNCTION openship_check_server_binding();
--> statement-breakpoint
CREATE TRIGGER reject_build_server BEFORE INSERT OR UPDATE OF action_config ON job
FOR EACH ROW EXECUTE FUNCTION openship_check_server_binding();
--> statement-breakpoint
CREATE TRIGGER reject_build_server BEFORE INSERT OR UPDATE OF server_id, server_ids ON job_run
FOR EACH ROW EXECUTE FUNCTION openship_check_server_binding();
--> statement-breakpoint
CREATE TRIGGER reject_build_server BEFORE INSERT OR UPDATE OF meta, status ON deployment
FOR EACH ROW EXECUTE FUNCTION openship_check_server_binding();
--> statement-breakpoint
CREATE TRIGGER reject_build_server BEFORE INSERT OR UPDATE OF source_server_id, target_server_id, finished_at ON docker_migration_run
FOR EACH ROW EXECUTE FUNCTION openship_check_server_binding();

-- Keep destination, billing and DNS references bound to the original credential ID.
-- Two separately named connections may already share a label across the old providers.
DO $$
DECLARE
  saved record;
  label text;
  suffix integer;
BEGIN
  FOR saved IN SELECT id, organization_id, selector, name FROM credential
               WHERE provider = 'cloudflare-workers' ORDER BY id FOR UPDATE LOOP
    label := saved.name;
    suffix := 1;
    WHILE EXISTS (
      SELECT 1 FROM credential WHERE provider = 'cloudflare'
        AND organization_id = saved.organization_id
        AND coalesce(selector, '') = coalesce(saved.selector, '') AND name = label
    ) LOOP
      suffix := suffix + 1;
      label := saved.name || ' (' || suffix || ')';
    END LOOP;
    UPDATE credential SET provider = 'cloudflare', name = label,
      public_fields = public_fields || '{"manageDns":"off","manageWorkers":"on"}'::jsonb
      WHERE id = saved.id;
  END LOOP;
END $$;

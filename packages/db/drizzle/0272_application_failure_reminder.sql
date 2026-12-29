CREATE TABLE "application_failure_reminder" (
  "organization_id" text NOT NULL,
  "project_id" text NOT NULL,
  "failure_key" text NOT NULL,
  "last_event_at" timestamp with time zone NOT NULL,
  "last_notified_at" timestamp with time zone NOT NULL,
  "streak" integer NOT NULL,
  PRIMARY KEY ("organization_id", "project_id", "failure_key"),
  CONSTRAINT "application_failure_reminder_owner_fk"
    FOREIGN KEY ("project_id", "organization_id") REFERENCES "project" ("id", "organization_id") ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX "application_failure_reminder_activity_idx" ON "application_failure_reminder" ("last_event_at");
--> statement-breakpoint
-- Legacy alerts had a single 15-minute interval and no activity checkpoint.
-- Keep that interval on upgrade. One notification can have many delivery rows.
-- created_at is a local timestamp populated by the database's now() default.
INSERT INTO "application_failure_reminder"
  ("organization_id", "project_id", "failure_key", "last_event_at", "last_notified_at", "streak")
SELECT d.organization_id, p.id,
       concat_ws('|', d.payload->>'level', d.payload->>'journey', d.payload->>'code'),
       max(d.created_at)::timestamptz, max(d.created_at)::timestamptz, 1
FROM notification_delivery d
JOIN project p ON p.id = d.payload->>'resourceId' AND p.organization_id = d.organization_id
WHERE d.category = 'application.failure'
  AND d.created_at > localtimestamp - interval '15 minutes'
  AND d.created_at <= localtimestamp
  AND d.payload->>'level' IN ('error', 'warn')
  AND length(d.payload->>'journey') BETWEEN 1 AND 173
  AND d.payload->>'journey' NOT LIKE '%|%'
  AND length(d.payload->>'code') BETWEEN 1 AND 48
  AND d.payload->>'code' NOT LIKE '%|%'
GROUP BY 1, 2, 3;

CREATE TABLE "static_site" (
  "organization_id" text PRIMARY KEY REFERENCES "organization"("id") ON DELETE RESTRICT,
  "workspace_id" text REFERENCES "cloud_workspace"("id") ON DELETE SET NULL,
  "hostname" text NOT NULL UNIQUE,
  "namespace" text NOT NULL,
  "publisher_id" text NOT NULL,
  "revision" text NOT NULL,
  "bytes" integer NOT NULL DEFAULT 0,
  "files" integer NOT NULL DEFAULT 0,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "published_at" timestamp
);

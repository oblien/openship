-- Only uploaded, prebuilt projects use the shared Pages exporter.
ALTER TABLE "project" ADD COLUMN "static_publisher_key" text;
--> statement-breakpoint
CREATE UNIQUE INDEX "uq_project_static_publisher_active" ON "project" ("organization_id")
  WHERE "static_publisher_key" IS NOT NULL AND "deleted_at" IS NULL;

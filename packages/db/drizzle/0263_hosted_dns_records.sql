CREATE TABLE "hosted_dns_record" (
  "organization_id" text NOT NULL,
  "project_id" text NOT NULL,
  "hostname" text NOT NULL,
  "target" text NOT NULL,
  "credential_id" text NOT NULL,
  "provider" text NOT NULL,
  "zone_id" text NOT NULL,
  "zone_name" text NOT NULL,
  "record_id" text NOT NULL,
  PRIMARY KEY ("organization_id", "project_id", "hostname", "credential_id", "zone_id"),
  CONSTRAINT "hosted_dns_record_project_fk" FOREIGN KEY ("project_id", "organization_id")
    REFERENCES "project" ("id", "organization_id") ON DELETE CASCADE,
  CONSTRAINT "hosted_dns_record_credential_fk" FOREIGN KEY ("organization_id", "credential_id")
    REFERENCES "credential" ("organization_id", "id")
);
--> statement-breakpoint
CREATE INDEX "hosted_dns_record_credential_idx" ON "hosted_dns_record" ("organization_id", "credential_id");

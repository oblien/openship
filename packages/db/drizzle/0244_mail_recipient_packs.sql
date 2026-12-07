CREATE TABLE managed_mail_pack (
  id text PRIMARY KEY,
  organization_id text NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  service_id text,
  request_id text NOT NULL,
  namespace text NOT NULL,
  return_url text NOT NULL,
  recipients integer NOT NULL,
  price_cents integer NOT NULL,
  checkout_id text UNIQUE,
  granted integer NOT NULL DEFAULT 0,
  month text,
  policy_pending boolean NOT NULL DEFAULT false,
  next_check timestamptz DEFAULT now(),
  UNIQUE (organization_id, request_id),
  FOREIGN KEY (organization_id, service_id) REFERENCES managed_mail_service(organization_id, id),
  CONSTRAINT managed_mail_pack_amount CHECK (price_cents > 0 AND recipients > 0 AND granted BETWEEN 0 AND recipients)
);
--> statement-breakpoint
CREATE INDEX managed_mail_pack_due ON managed_mail_pack(next_check);
--> statement-breakpoint
CREATE INDEX managed_mail_pack_owner ON managed_mail_pack(organization_id, service_id, month);

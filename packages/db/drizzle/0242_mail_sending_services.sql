ALTER TABLE managed_mail_service ADD COLUMN sending_enabled boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE managed_mail_account ADD COLUMN sending_baseline jsonb;
--> statement-breakpoint
ALTER TABLE managed_mail_service ADD CONSTRAINT managed_mail_service_owner UNIQUE (organization_id, id);
--> statement-breakpoint
CREATE TABLE managed_mail_sender (
  organization_id text NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  domain text NOT NULL,
  service_id text,
  FOREIGN KEY (organization_id, service_id) REFERENCES managed_mail_service(organization_id, id),
  provider_id text,
  released boolean NOT NULL DEFAULT false,
  PRIMARY KEY (organization_id, domain),
  UNIQUE (organization_id, provider_id)
);
--> statement-breakpoint
CREATE TABLE managed_mail_submission (
  organization_id text NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  request_id text NOT NULL,
  service_id text,
  FOREIGN KEY (organization_id, service_id) REFERENCES managed_mail_service(organization_id, id),
  payload_hash text NOT NULL,
  recipients integer NOT NULL CONSTRAINT managed_mail_submission_recipients CHECK (recipients > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  receipt_id text,
  checked_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'pending' CONSTRAINT managed_mail_submission_status CHECK (status IN ('pending', 'accepted', 'released')),
  PRIMARY KEY (organization_id, request_id),
  UNIQUE (organization_id, receipt_id)
);
--> statement-breakpoint
CREATE INDEX managed_mail_submission_usage ON managed_mail_submission (organization_id, service_id, created_at);
--> statement-breakpoint
CREATE INDEX managed_mail_submission_pending ON managed_mail_submission (checked_at) WHERE status = 'pending' AND receipt_id IS NOT NULL;
--> statement-breakpoint
WITH saved_senders AS (
  SELECT organization_id, id AS service_id, dedicated_order->>'inboxSenderId' AS provider_id,
         lower(coalesce(dedicated_order->>'inboxDomainDraft', dedicated_order#>>'{worker,customerDns,domain}')) AS domain
  FROM managed_mail_service
  WHERE organization_id IS NOT NULL AND order_state = 'funded' AND dedicated_order->>'inboxSenderId' IS NOT NULL
), candidates AS (
  SELECT *, count(*) OVER (PARTITION BY organization_id, domain) AS domain_owners,
            count(*) OVER (PARTITION BY organization_id, provider_id) AS sender_owners
  FROM saved_senders
)
INSERT INTO managed_mail_sender (organization_id, domain, service_id, provider_id)
SELECT organization_id, domain, service_id, provider_id FROM candidates
WHERE domain IS NOT NULL AND domain_owners = 1 AND sender_owners = 1;
--> statement-breakpoint
UPDATE managed_mail_service SET sending_enabled = true WHERE id IN (SELECT service_id FROM managed_mail_sender);

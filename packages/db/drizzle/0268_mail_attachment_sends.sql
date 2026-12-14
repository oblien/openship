ALTER TABLE "managed_mail_submission"
  ADD COLUMN "replay_encrypted" text,
  ADD COLUMN "replay_expires_at" timestamptz,
  ADD CONSTRAINT "managed_mail_submission_replay" CHECK (
    ("replay_encrypted" IS NULL AND "replay_expires_at" IS NULL) OR
    ("replay_encrypted" IS NOT NULL AND "replay_expires_at" IS NOT NULL AND "status" = 'pending' AND "receipt_id" IS NULL)
  ),
  ADD COLUMN "attachment_sends" integer DEFAULT 0 NOT NULL,
  ADD CONSTRAINT "managed_mail_submission_attachment_sends" CHECK ("attachment_sends" >= 0);
--> statement-breakpoint
CREATE INDEX "managed_mail_submission_replay_due" ON "managed_mail_submission" ("checked_at") WHERE "replay_expires_at" IS NOT NULL;

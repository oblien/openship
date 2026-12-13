ALTER TABLE "managed_mail_submission"
  ADD COLUMN "attachment_sends" integer DEFAULT 0 NOT NULL,
  ADD CONSTRAINT "managed_mail_submission_attachment_sends" CHECK ("attachment_sends" >= 0);

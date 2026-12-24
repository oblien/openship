ALTER TABLE "managed_mail_account"
  ADD COLUMN "newsletter_setup" text DEFAULT 'pending' NOT NULL
  CHECK ("newsletter_setup" IN ('pending', 'configured', 'paused'));

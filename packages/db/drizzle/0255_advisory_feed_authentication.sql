ALTER TABLE "advisory_feed"
  ADD COLUMN IF NOT EXISTS "authentication_rejected" boolean DEFAULT false NOT NULL;

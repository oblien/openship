ALTER TABLE "route_protection" ADD COLUMN IF NOT EXISTS "cloudflare_only" boolean DEFAULT false NOT NULL;

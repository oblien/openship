ALTER TABLE "env_var" ADD COLUMN "phase" text DEFAULT 'both' NOT NULL CONSTRAINT "env_var_phase_check" CHECK ("phase" IN ('both', 'build', 'runtime'));

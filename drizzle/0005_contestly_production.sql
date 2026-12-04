ALTER TABLE staging_runs ADD COLUMN run_mode TEXT CHECK (run_mode IN ('publish','verify'));
--> statement-breakpoint
CREATE INDEX staging_baseline ON staging_runs(job, run_mode, status, started_at DESC);

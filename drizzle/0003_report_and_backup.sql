CREATE TABLE monitor_check_origins (
  trigger TEXT PRIMARY KEY CHECK (trigger IN ('schedule','workflow_dispatch','workflow_run')),
  checked_at INTEGER NOT NULL,
  run_id TEXT NOT NULL
);
--> statement-breakpoint
ALTER TABLE staging_runs ADD COLUMN job TEXT NOT NULL DEFAULT 'contestly';
--> statement-breakpoint
ALTER TABLE staging_runs ADD COLUMN evidence_json TEXT;
--> statement-breakpoint
ALTER TABLE staging_incidents ADD COLUMN job TEXT NOT NULL DEFAULT 'contestly';
--> statement-breakpoint
DROP INDEX staging_one_open_incident;
--> statement-breakpoint
CREATE UNIQUE INDEX staging_one_open_incident_per_job ON staging_incidents(job) WHERE resolved_at IS NULL;
--> statement-breakpoint
CREATE INDEX staging_runs_job_recent ON staging_runs(job, started_at DESC);
--> statement-breakpoint
CREATE INDEX staging_runs_job_expected ON staging_runs(job, expected_at);
--> statement-breakpoint
ALTER TABLE runs ADD COLUMN monitor_trigger TEXT;
--> statement-breakpoint
CREATE TABLE monitor_report_settings (
  id INTEGER PRIMARY KEY CHECK (id=1),
  started_at INTEGER NOT NULL
);

CREATE TABLE monitor_timer_heartbeat (
  id INTEGER PRIMARY KEY CHECK (id=1),
  checked_at INTEGER NOT NULL
);
--> statement-breakpoint
ALTER TABLE staging_runs ADD COLUMN review_json TEXT;
--> statement-breakpoint
ALTER TABLE staging_incidents ADD COLUMN source_key TEXT;
--> statement-breakpoint
DROP INDEX staging_one_open_incident_per_job;
--> statement-breakpoint
CREATE UNIQUE INDEX staging_one_open_incident_per_source ON staging_incidents(job, COALESCE(source_key,'')) WHERE resolved_at IS NULL;
--> statement-breakpoint
CREATE TABLE staging_incident_attempts_by_source (
  incident_id TEXT NOT NULL REFERENCES staging_incidents(id),
  run_id TEXT NOT NULL REFERENCES staging_runs(id),
  PRIMARY KEY(incident_id, run_id)
);

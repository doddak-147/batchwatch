CREATE TABLE staging_runs (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  trigger TEXT NOT NULL CHECK (trigger IN ('schedule','workflow_dispatch')),
  scenario TEXT NOT NULL CHECK (scenario IN ('healthy','layout','duplicate','error')),
  expected_at INTEGER,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  status TEXT NOT NULL CHECK (status IN ('running','succeeded','failed')),
  raw_count INTEGER,
  unique_count INTEGER,
  duplicate_count INTEGER,
  failure_kind TEXT
);
--> statement-breakpoint
CREATE INDEX staging_runs_recent ON staging_runs(started_at DESC);
--> statement-breakpoint
CREATE TABLE staging_incidents (
  id TEXT PRIMARY KEY,
  root_run_id TEXT NOT NULL REFERENCES staging_runs(id),
  latest_run_id TEXT NOT NULL REFERENCES staging_runs(id),
  failure_kind TEXT NOT NULL,
  expected_at INTEGER,
  opened_at INTEGER NOT NULL,
  resolved_at INTEGER
);
--> statement-breakpoint
CREATE UNIQUE INDEX staging_one_open_incident ON staging_incidents((1)) WHERE resolved_at IS NULL;
--> statement-breakpoint
CREATE INDEX staging_incidents_recent ON staging_incidents(opened_at DESC);
--> statement-breakpoint
CREATE TABLE staging_incident_attempts (
  incident_id TEXT NOT NULL REFERENCES staging_incidents(id),
  run_id TEXT NOT NULL UNIQUE REFERENCES staging_runs(id),
  PRIMARY KEY(incident_id, run_id)
);

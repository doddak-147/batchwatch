CREATE TABLE IF NOT EXISTS job_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  input_mode TEXT NOT NULL CHECK (input_mode IN ('healthy', 'layout', 'error', 'duplicate')),
  next_due_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS schedule_slots (
  id TEXT PRIMARY KEY,
  scheduled_at INTEGER NOT NULL,
  deadline_at INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('timer', 'demo'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  slot_id TEXT UNIQUE REFERENCES schedule_slots(id),
  incident_id TEXT REFERENCES incidents(id),
  parent_run_id TEXT REFERENCES runs(id),
  trigger TEXT NOT NULL CHECK (trigger IN ('baseline', 'manual', 'scheduled', 'retry')),
  input_mode TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  raw_count INTEGER,
  unique_count INTEGER,
  duplicate_count INTEGER,
  failure_kind TEXT,
  log_json TEXT NOT NULL DEFAULT '[]'
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS incidents (
  id TEXT PRIMARY KEY,
  origin_run_id TEXT UNIQUE REFERENCES runs(id),
  latest_run_id TEXT REFERENCES runs(id),
  slot_id TEXT UNIQUE REFERENCES schedule_slots(id),
  kind TEXT NOT NULL CHECK (kind IN ('missing', 'low_yield', 'execution', 'duplicates', 'timeout')),
  state TEXT NOT NULL CHECK (state IN ('open', 'resolved')),
  opened_at INTEGER NOT NULL,
  detected_after_ms INTEGER NOT NULL,
  resolved_at INTEGER,
  CHECK (origin_run_id IS NOT NULL OR slot_id IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS contest_records (
  run_id TEXT NOT NULL REFERENCES runs(id),
  external_id TEXT NOT NULL,
  title TEXT NOT NULL,
  PRIMARY KEY (run_id, external_id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS runs_active_retry ON runs(incident_id)
WHERE status = 'running' AND incident_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS runs_recent ON runs(started_at DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS incidents_recent ON incidents(state, opened_at DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS slots_due ON schedule_slots(deadline_at);

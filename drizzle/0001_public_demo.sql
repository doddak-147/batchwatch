ALTER TABLE schedule_slots ADD COLUMN scope TEXT NOT NULL DEFAULT 'operations';
--> statement-breakpoint
ALTER TABLE runs ADD COLUMN scope TEXT NOT NULL DEFAULT 'operations';
--> statement-breakpoint
ALTER TABLE incidents ADD COLUMN scope TEXT NOT NULL DEFAULT 'operations';
--> statement-breakpoint
CREATE TABLE monitor_settings (
  scope TEXT PRIMARY KEY,
  input_mode TEXT NOT NULL CHECK (input_mode IN ('healthy', 'layout', 'error', 'duplicate')),
  next_due_at INTEGER
);
--> statement-breakpoint
INSERT INTO monitor_settings (scope, input_mode, next_due_at)
SELECT 'operations', input_mode, next_due_at FROM job_settings WHERE id = 1;
--> statement-breakpoint
CREATE TABLE demo_sessions (
  scope TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  actions INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE monitor_heartbeat (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  checked_at INTEGER NOT NULL,
  source TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX demo_sessions_expiry ON demo_sessions(expires_at);
--> statement-breakpoint
CREATE INDEX runs_scope_recent ON runs(scope, started_at DESC);
--> statement-breakpoint
CREATE INDEX incidents_scope_recent ON incidents(scope, state, opened_at DESC);
--> statement-breakpoint
CREATE INDEX slots_scope_due ON schedule_slots(scope, deadline_at);

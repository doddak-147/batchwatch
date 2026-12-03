ALTER TABLE incidents ADD COLUMN retry_due_at INTEGER;
--> statement-breakpoint
ALTER TABLE incidents ADD COLUMN retry_reason TEXT;
--> statement-breakpoint
ALTER TABLE incidents ADD COLUMN retry_attempts INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE runs ADD COLUMN auto_retry_number INTEGER;
--> statement-breakpoint
CREATE UNIQUE INDEX runs_auto_retry ON runs(incident_id, auto_retry_number) WHERE auto_retry_number IS NOT NULL;
--> statement-breakpoint
CREATE INDEX incidents_due_retry ON incidents(scope, retry_due_at) WHERE state='open' AND retry_due_at IS NOT NULL;
--> statement-breakpoint
CREATE TABLE monitor_fallback_heartbeat (
  id INTEGER PRIMARY KEY CHECK (id=1),
  checked_at INTEGER NOT NULL
);

CREATE TABLE monitor_systemd_heartbeat (
  id INTEGER PRIMARY KEY CHECK (id=1),
  checked_at INTEGER NOT NULL,
  collection_enabled_at INTEGER
);
--> statement-breakpoint
CREATE TABLE operation_notifications (
  id TEXT PRIMARY KEY,
  incident_id TEXT NOT NULL REFERENCES staging_incidents(id),
  run_id TEXT NOT NULL REFERENCES staging_runs(id),
  state TEXT NOT NULL CHECK (state IN ('opened','resolved')),
  occurred_at INTEGER NOT NULL,
  delivered_at INTEGER
);
--> statement-breakpoint
CREATE INDEX pending_operation_notifications ON operation_notifications(occurred_at, id) WHERE delivered_at IS NULL;
--> statement-breakpoint
ALTER TABLE staging_runs ADD COLUMN collector_mode TEXT CHECK (collector_mode IN ('observe','enforce'));

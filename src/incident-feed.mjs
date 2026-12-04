import { UserError } from './monitor.mjs';
import { stagingRunUrl } from './job-policies.mjs';

export function recentAlerts(demoIncidents, stagingIncidents) {
  const alerts = [];
  for (const [source, incidents] of [['demo', demoIncidents], ['staging', stagingIncidents]]) {
    for (const incident of incidents) {
      const kind = incident.kind ?? incident.failure_kind;
      const job = incident.job ?? null;
      const sourceKey = incident.source_key ?? null;
      alerts.push({ id: incident.id + ':opened', incident_id: incident.id, source, job, source_key: sourceKey, kind, state: 'opened', at: incident.opened_at });
      if (incident.resolved_at != null) {
        alerts.push({ id: incident.id + ':resolved', incident_id: incident.id, source, job, source_key: sourceKey, kind, state: 'resolved', at: incident.resolved_at });
      }
    }
  }
  return alerts.sort((a, b) => b.at - a.at || (a.state === b.state ? 0 : a.state === 'resolved' ? -1 : 1)).slice(0, 24);
}

export async function incidentTimeline(db, scope, id) {
  const incident = await db.prepare(
    'SELECT i.kind, i.opened_at, i.resolved_at, i.retry_due_at, i.retry_reason, i.retry_attempts, ' +
    'COALESCE(r.started_at,(SELECT MIN(a.started_at) FROM runs a WHERE a.incident_id=i.id AND a.scope=i.scope)) AS first_started_at, ' +
    's.scheduled_at AS expected_at ' +
    'FROM incidents i LEFT JOIN runs r ON r.id=i.origin_run_id LEFT JOIN schedule_slots s ON s.id=COALESCE(i.slot_id,r.slot_id) ' +
    'WHERE i.scope=? AND i.id=?',
  ).bind(scope, id).first();
  if (!incident) throw new UserError(404, '장애 기록을 찾을 수 없습니다.');
  const { results } = await db.prepare(
    'SELECT id, status, started_at, finished_at, unique_count, duplicate_count, auto_retry_number FROM runs ' +
    'WHERE scope=? AND (incident_id=? OR id=(SELECT origin_run_id FROM incidents WHERE id=?)) ORDER BY started_at DESC, rowid DESC LIMIT 30',
  ).bind(scope, id, id).all();
  return { ...incident, attempts: results };
}

export async function stagingTimeline(db, id) {
  const incident = await db.prepare(
    'SELECT i.job, i.source_key, i.failure_kind AS kind, i.opened_at, i.resolved_at, i.expected_at, root.started_at AS first_started_at ' +
    'FROM staging_incidents i JOIN staging_runs root ON root.id=i.root_run_id WHERE i.id=?',
  ).bind(id).first();
  if (!incident) throw new UserError(404, '테스트 수집 장애를 찾을 수 없습니다.');
  const { results } = await db.prepare(
    'SELECT r.run_id, r.attempt, r.status, r.started_at, r.finished_at, r.unique_count, r.duplicate_count, r.evidence_json ' +
    'FROM (SELECT run_id FROM staging_incident_attempts WHERE incident_id=? UNION ' +
    'SELECT run_id FROM staging_incident_attempts_by_source WHERE incident_id=?) a JOIN staging_runs r ON r.id=a.run_id ' +
    'ORDER BY r.started_at DESC, r.rowid DESC LIMIT 30',
  ).bind(id, id).all();
  return {
    ...incident,
    attempts: results.map(({ evidence_json, ...run }) => {
      const evidence = evidence_json ? JSON.parse(evidence_json) : null;
      const metric = evidence?.sources?.[incident.source_key];
      const status = metric ? (metric.status === 'success' && !metric.anomaly ? 'succeeded' : 'failed') : run.status;
      return { ...run, status, evidence, source_url: stagingRunUrl(incident.job, run.run_id, run.attempt) };
    }),
  };
}

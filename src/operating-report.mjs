import { dayMs, stagingJobs } from './job-policies.mjs';
import { operationsScope, scheduleGraceMs, scheduleIntervalMs } from './monitor.mjs';

const days = 7;

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function summarizeSchedule({ policy, enabledAt, executions, recoveries, since, until }) {
  const result = { on_time: 0, late: 0, failed: 0, missed: 0, pending: 0 };
  const successes = executions.filter((run) => run.status === 'succeeded' && run.finished_at != null);
  const latestSuccess = successes.length ? Math.max(...successes.map((run) => run.finished_at)) : null;
  const bySlot = new Map();
  for (const run of executions) {
    const attempts = bySlot.get(run.expected_at) ?? [];
    attempts.push(run);
    bySlot.set(run.expected_at, attempts);
  }

  if (enabledAt != null) {
    const start = Math.max(since, enabledAt);
    const first = Math.ceil((start - policy.offset) / policy.interval) * policy.interval + policy.offset;
    for (let due = first; due <= until; due += policy.interval) {
      const attempts = bySlot.get(due) ?? [];
      const successful = attempts.filter((run) => run.status === 'succeeded' && run.finished_at != null);
      const deadline = due + policy.grace;
      if (successful.some((run) => run.finished_at <= deadline)) result.on_time++;
      else if (successful.length) result.late++;
      else if (until < deadline) result.pending++;
      else if (attempts.length) result.failed++;
      else result.missed++;
    }
  }
  const evaluated = result.on_time + result.late + result.failed + result.missed;
  return {
    ...result, evaluated, latest_success_at: latestSuccess, enabled_at: enabledAt,
    median_recovery_ms: median(recoveries.map((item) => item.resolved_at - item.opened_at)),
    recovery_count: recoveries.length,
  };
}

export async function readSevenDayReport(db, until = Date.now()) {
  const since = until - days * dayMs;
  const [
    baseline, timing, internalRuns, internalIncidents, externalRuns, externalIncidents, activation,
  ] = await Promise.all([
    db.prepare('SELECT started_at FROM monitor_report_settings WHERE id=1').first(),
    db.prepare('SELECT next_due_at FROM monitor_settings WHERE scope=?').bind(operationsScope).first(),
    db.prepare(
      "SELECT s.scheduled_at AS expected_at, r.status, r.finished_at FROM runs r " +
      "LEFT JOIN incidents i ON i.id=r.incident_id AND r.auto_retry_number IS NOT NULL " +
      "LEFT JOIN runs root ON root.id=i.origin_run_id OR (i.origin_run_id IS NULL AND root.slot_id=i.slot_id) " +
      "JOIN schedule_slots s ON s.id=COALESCE(r.slot_id,root.slot_id) " +
      "WHERE r.scope=? AND s.kind='timer' AND (" +
      "(r.trigger='scheduled' AND r.monitor_trigger IN ('schedule','fallback','local')) OR " +
      "(r.auto_retry_number IS NOT NULL AND root.trigger='scheduled' AND root.monitor_trigger IN ('schedule','fallback','local'))) " +
      "AND s.scheduled_at BETWEEN ? AND ?",
    ).bind(operationsScope, since, until).all(),
    db.prepare(
      'SELECT i.opened_at, i.resolved_at FROM incidents i LEFT JOIN runs r ON r.id=i.origin_run_id ' +
      'JOIN schedule_slots s ON s.id=COALESCE(i.slot_id,r.slot_id) ' +
      "WHERE i.scope=? AND s.kind='timer' AND i.resolved_at BETWEEN ? AND ?",
    ).bind(operationsScope, since, until).all(),
    db.prepare(
      "SELECT job, expected_at, status, finished_at FROM staging_runs WHERE trigger='schedule' AND expected_at BETWEEN ? AND ?",
    ).bind(since, until).all(),
    db.prepare(
      'SELECT job, opened_at, resolved_at FROM staging_incidents WHERE expected_at IS NOT NULL AND resolved_at BETWEEN ? AND ?',
    ).bind(since, until).all(),
    db.prepare('SELECT job, MIN(COALESCE(expected_at, started_at)) AS began FROM staging_runs GROUP BY job').all(),
  ]);
  const started = Object.fromEntries(activation.results.map((row) => [row.job, row.began]));
  const offset = (timing?.next_due_at ?? 0) % scheduleIntervalMs;
  const firstInternalSlot = baseline
    ? (Math.floor((baseline.started_at - offset) / scheduleIntervalMs) + 1) * scheduleIntervalMs + offset
    : null;
  const definitions = [
    {
      key: 'operations', title: 'BatchWatch 예약 점검 데이터 수집',
      policy: { interval: scheduleIntervalMs, offset, grace: scheduleGraceMs },
      enabledAt: firstInternalSlot, executions: internalRuns.results, recoveries: internalIncidents.results,
    },
    ...Object.entries(stagingJobs).map(([key, policy]) => ({
      key, title: policy.title, policy, enabledAt: started[key] ?? null,
      executions: externalRuns.results.filter((row) => row.job === key),
      recoveries: externalIncidents.results.filter((row) => row.job === key),
    })),
  ];
  return {
    since, until, days,
    jobs: definitions.map(({ key, title, ...row }) => ({
      key, title, grace_ms: row.policy.grace, ...summarizeSchedule({ ...row, since, until }),
    })),
  };
}

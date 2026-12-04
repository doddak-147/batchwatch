import { dayMs, stagingJobs, stagingRunUrl } from './job-policies.mjs';
import { operationsScope, scheduleGraceMs, scheduleIntervalMs, UserError } from './monitor.mjs';

const days = 7;
const pageSize = 15;

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function scheduleSlots({ policy, enabledAt, executions, since, until }) {
  if (enabledAt == null) return [];
  const bySlot = new Map();
  for (const run of executions) {
    if (run.started_at > until) continue;
    const attempts = bySlot.get(run.expected_at) ?? [];
    attempts.push(run.finished_at > until ? { ...run, status: 'running', finished_at: null } : run);
    bySlot.set(run.expected_at, attempts);
  }

  const start = Math.max(since, enabledAt);
  const first = Math.ceil((start - policy.offset) / policy.interval) * policy.interval + policy.offset;
  const slots = [];
  for (let due = first; due <= until; due += policy.interval) {
    const attempts = bySlot.get(due) ?? [];
    const successful = attempts.filter((run) => run.status === 'succeeded' && run.finished_at != null);
    const deadline = due + policy.grace;
    const status = successful.some((run) => run.finished_at <= deadline) ? 'on_time' :
      successful.length ? 'late' : until < deadline ? 'pending' : attempts.length ? 'failed' : 'missed';
    slots.push({ expected_at: due, deadline_at: deadline, status, attempts });
  }
  return slots;
}

export function summarizeSchedule({ recoveries, ...range }) {
  const result = { on_time: 0, late: 0, failed: 0, missed: 0, pending: 0 };
  const slots = scheduleSlots(range);
  for (const slot of slots) result[slot.status]++;
  const successes = slots.flatMap(({ attempts }) => attempts).filter((run) => run.status === 'succeeded' && run.finished_at != null);
  const latestSuccess = successes.length ? Math.max(...successes.map((run) => run.finished_at)) : null;
  const evaluated = result.on_time + result.late + result.failed + result.missed;
  return {
    ...result, evaluated, latest_success_at: latestSuccess, enabled_at: range.enabledAt,
    median_recovery_ms: median(recoveries.map((item) => item.resolved_at - item.opened_at)),
    recovery_count: recoveries.length,
  };
}

async function reportJobs(db, until) {
  const since = until - days * dayMs;
  const [
    baseline, timing, internalRuns, internalIncidents, externalRuns, externalIncidents, activation, systemd,
  ] = await Promise.all([
    db.prepare('SELECT started_at FROM monitor_report_settings WHERE id=1').first(),
    db.prepare('SELECT next_due_at FROM monitor_settings WHERE scope=?').bind(operationsScope).first(),
    db.prepare(
      "SELECT s.scheduled_at AS expected_at, r.id, r.status, r.started_at, r.finished_at, r.monitor_trigger, r.auto_retry_number FROM runs r " +
      "LEFT JOIN incidents i ON i.id=r.incident_id AND r.auto_retry_number IS NOT NULL " +
      "LEFT JOIN runs root ON root.id=i.origin_run_id OR (i.origin_run_id IS NULL AND root.slot_id=i.slot_id) " +
      "JOIN schedule_slots s ON s.id=COALESCE(r.slot_id,root.slot_id) " +
      "WHERE r.scope=? AND s.kind='timer' AND (" +
      "(r.trigger='scheduled' AND r.monitor_trigger IN ('schedule','timer','systemd','fallback','local')) OR " +
      "(r.auto_retry_number IS NOT NULL AND root.trigger='scheduled' AND root.monitor_trigger IN ('schedule','timer','systemd','fallback','local'))) " +
      "AND s.scheduled_at BETWEEN ? AND ? ORDER BY r.started_at, r.id",
    ).bind(operationsScope, since, until).all(),
    db.prepare(
      'SELECT i.id, i.kind, s.scheduled_at AS expected_at, i.opened_at, i.resolved_at FROM incidents i LEFT JOIN runs r ON r.id=i.origin_run_id ' +
      'JOIN schedule_slots s ON s.id=COALESCE(i.slot_id,r.slot_id) ' +
      "WHERE i.scope=? AND s.kind='timer' AND i.resolved_at BETWEEN ? AND ? ORDER BY i.resolved_at DESC, i.id",
    ).bind(operationsScope, since, until).all(),
    db.prepare(
      "SELECT job, run_id, attempt, expected_at, status, started_at, finished_at FROM staging_runs " +
      "WHERE trigger='schedule' AND expected_at BETWEEN ? AND ? ORDER BY started_at, id",
    ).bind(since, until).all(),
    db.prepare(
      'SELECT job, id, source_key, failure_kind AS kind, expected_at, opened_at, resolved_at FROM staging_incidents ' +
      'WHERE expected_at IS NOT NULL AND resolved_at BETWEEN ? AND ? ORDER BY resolved_at DESC, id',
    ).bind(since, until).all(),
    db.prepare('SELECT job, MIN(COALESCE(expected_at, started_at)) AS began FROM staging_runs GROUP BY job').all(),
    db.prepare('SELECT collection_enabled_at FROM monitor_systemd_heartbeat WHERE id=1').first(),
  ]);
  const started = Object.fromEntries(activation.results.map((row) => [row.job, row.began]));
  const serverStart = systemd?.collection_enabled_at;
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
      key, title: policy.title, policy, enabledAt: policy.systemd && serverStart != null
        ? Math.min(started[key] ?? serverStart, serverStart) : started[key] ?? null,
      executions: externalRuns.results.filter((row) => row.job === key).map(({ job, run_id, attempt, ...run }) => ({
        ...run, attempt, source_url: stagingRunUrl(job, run_id, attempt),
      })),
      recoveries: externalIncidents.results.filter((row) => row.job === key),
    })),
  ];
  return { since, until, days, definitions };
}

export async function readSevenDayReport(db, until = Date.now()) {
  const { since, days, definitions } = await reportJobs(db, until);
  return { since, until, days, jobs: definitions.map(({ key, title, ...row }) => ({
    key, title, grace_ms: row.policy.grace, ...summarizeSchedule({ ...row, since, until }),
  })) };
}

export async function readReportDetails(db, key, { until, category, page }) {
  if (key !== 'operations' && !Object.hasOwn(stagingJobs, key)) throw new UserError(404, '리포트 작업을 찾을 수 없습니다.');
  const { since, definitions } = await reportJobs(db, until);
  const definition = definitions.find((item) => item.key === key);
  const rows = category === 'recoveries' ? definition.recoveries : scheduleSlots({ ...definition, since, until }).reverse();
  const start = (page - 1) * pageSize;
  return { key, title: definition.title, category, since, until, page, page_size: pageSize, total: rows.length, rows: rows.slice(start, start + pageSize) };
}

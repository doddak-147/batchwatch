import { minimumRecords } from './collector.mjs';
import { UserError } from './monitor.mjs';
import { minuteMs, stagingJobs, stagingRunUrl } from './job-policies.mjs';
import { productionMetrics, productionOutcome, sameProductionEvent, validCount } from './production-metrics.mjs';

const completionTimeoutMs = 5 * minuteMs;
const productionTimeoutMs = 35 * minuteMs;
const productionJob = 'contestly-production';
const scenarios = ['healthy', 'layout', 'duplicate', 'error'];

function scheduledSlot(startedAt, { interval, offset }) {
  return Math.floor((startedAt - offset) / interval) * interval + offset;
}

function summary(run) {
  const { evidence_json, ...fields } = run;
  return {
    ...fields,
    evidence: evidence_json ? JSON.parse(evidence_json) : null,
    source_url: stagingRunUrl(run.job, run.run_id, run.attempt),
  };
}

async function finishStaging(db, id, at, outcome, trackIncident) {
  const status = outcome.kind ? 'failed' : 'succeeded';
  const latest =
    "FROM staging_runs r WHERE r.id=? AND r.finished_at=? AND r.status=? AND NOT EXISTS (" +
    "SELECT 1 FROM staging_runs newer WHERE newer.job=r.job AND newer.run_mode IS NOT 'verify' AND newer.finished_at IS NOT NULL AND " +
    "(newer.started_at>r.started_at OR (newer.started_at=r.started_at AND newer.rowid>r.rowid)))";
  const statements = [db.prepare(
    "UPDATE staging_runs SET finished_at=?, status=?, raw_count=?, unique_count=?, duplicate_count=?, failure_kind=?, evidence_json=? " +
    "WHERE id=? AND status='running'",
  ).bind(at, status, outcome.raw, outcome.unique, outcome.duplicates, outcome.kind, outcome.evidence ?? null, id)];

  if (!trackIncident) {
    await statements[0].run();
    return;
  }
  if (outcome.kind) {
    statements.push(
      db.prepare(
        'INSERT OR IGNORE INTO staging_incidents (id, root_run_id, latest_run_id, failure_kind, expected_at, opened_at, job) ' +
        "SELECT 'staging-'||r.id, r.id, r.id, r.failure_kind, r.expected_at, r.finished_at, r.job " + latest,
      ).bind(id, at, status),
      db.prepare('UPDATE staging_incidents SET latest_run_id=? WHERE resolved_at IS NULL AND job=(SELECT job FROM staging_runs WHERE id=?) AND EXISTS (SELECT 1 ' + latest + ')')
        .bind(id, id, id, at, status),
    );
  } else {
    statements.push(
      db.prepare('UPDATE staging_incidents SET latest_run_id=?, resolved_at=? WHERE resolved_at IS NULL AND job=(SELECT job FROM staging_runs WHERE id=?) AND EXISTS (SELECT 1 ' + latest + ')')
        .bind(id, at, id, id, at, status),
    );
  }
  statements.push(db.prepare(
    'INSERT OR IGNORE INTO staging_incident_attempts (incident_id, run_id) ' +
    'SELECT i.id, r.id FROM staging_incidents i JOIN staging_runs r ON r.id=i.latest_run_id WHERE r.id=?',
  ).bind(id));
  await db.batch(statements);
}

export async function recordStaging(db, identity, event, at = Date.now()) {
  const { runId, attempt, trigger, job = 'contestly' } = identity;
  const id = (job === 'contestly' ? '' : job + '-') + runId + '-' + attempt;
  const previous = await db.prepare('SELECT * FROM staging_runs WHERE id=?').bind(id).first();
  const production = job === productionJob;

  if (event?.phase === 'start') {
    const scenario = production ? 'healthy' : event.scenario;
    const mode = production ? event.mode : null;
    if (!(job === 'backup' ? ['healthy', 'error'] : scenarios).includes(scenario) ||
        (production && (!['publish', 'verify'].includes(mode) || (trigger === 'schedule' && mode !== 'publish')))) {
      throw new UserError(400, '등록된 실행 모드가 아닙니다.');
    }
    const expectedAt = trigger === 'schedule' ? scheduledSlot(at, stagingJobs[job]) : null;
    await db.prepare(
      "INSERT OR IGNORE INTO staging_runs (id, run_id, attempt, trigger, scenario, expected_at, started_at, status, job, run_mode) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?)",
    ).bind(id, runId, attempt, trigger, scenario, expectedAt, at, job, mode).run();
    const recorded = await db.prepare('SELECT * FROM staging_runs WHERE id=?').bind(id).first();
    if (recorded.scenario !== scenario || recorded.run_mode !== mode) throw new UserError(409, '기존 실행 모드와 다릅니다.');
    return summary(recorded);
  } else {
    if (!['complete', 'error'].includes(event?.phase)) throw new UserError(400, '테스트 실행 이벤트를 확인해 주세요.');
    if (!previous) throw new UserError(409, '이 실행의 시작 기록을 먼저 보내 주세요.');
    let result = { kind: 'execution', raw: null, unique: null, duplicates: null };
    const productionInput = production && event.phase === 'complete' ? productionMetrics(event) : null;
    if (productionInput && previous.status === 'running') {
      result = await productionOutcome(db, productionInput, previous);
    } else if (event.phase === 'complete' && job === 'backup') {
      const {
        expected_rows, restored_rows, integrity_ok, required_tables_ok, checksum_match,
      } = event;
      if (!validCount(expected_rows) || expected_rows < 1 || !validCount(restored_rows) ||
          ![integrity_ok, required_tables_ok, checksum_match].every((value) => typeof value === 'boolean')) {
        throw new UserError(400, '백업 복원 검증 값을 확인해 주세요.');
      }
      const kind = !integrity_ok ? 'backup_integrity' :
        !required_tables_ok ? 'backup_schema' :
        expected_rows !== restored_rows || !checksum_match ? 'backup_checksum' : null;
      result = {
        kind, raw: expected_rows, unique: restored_rows, duplicates: null,
        evidence: JSON.stringify({ expected_rows, restored_rows, integrity_ok, required_tables_ok, checksum_match }),
      };
    } else if (event.phase === 'complete' && !production) {
      const { raw_count: raw, unique_count: unique } = event;
      if (!validCount(raw) || !validCount(unique) || unique > raw) throw new UserError(400, '수집 건수 값이 올바르지 않습니다.');
      const duplicates = raw - unique;
      const kind = unique < minimumRecords ? 'low_yield' : duplicates > 0 ? 'duplicates' : null;
      result = { kind, raw, unique, duplicates };
    }
    if (previous.status === 'running') {
      await finishStaging(db, id, at, result, previous.run_mode !== 'verify');
    }
    const recorded = await db.prepare('SELECT * FROM staging_runs WHERE id=?').bind(id).first();
    const matches = productionInput ? sameProductionEvent(recorded, productionInput) :
      recorded.failure_kind === result.kind && recorded.raw_count === result.raw && recorded.unique_count === result.unique &&
      recorded.evidence_json === (result.evidence ?? null);
    if (!matches) {
      throw new UserError(409, '이미 기록된 종료 이벤트와 결과가 다릅니다.');
    }
    return summary(recorded);
  }
}

export async function closeInterruptedStaging(db, at) {
  const { results } = await db.prepare(
    "SELECT id, run_mode FROM staging_runs WHERE status='running' AND ((job=? AND started_at<=?) OR (job<>? AND started_at<=?)) " +
    "ORDER BY started_at LIMIT 20",
  ).bind(productionJob, at - productionTimeoutMs, productionJob, at - completionTimeoutMs).all();
  for (const run of results) {
    await finishStaging(db, run.id, at, { kind: 'timeout', raw: null, unique: null, duplicates: null }, run.run_mode !== 'verify');
  }
}

export async function stagingStatus(db) {
  const [runs, cases, ...snapshots] = await Promise.all([
    db.prepare('SELECT * FROM staging_runs ORDER BY started_at DESC, rowid DESC LIMIT 16').all(),
    db.prepare(
      'SELECT i.*, root.started_at AS first_started_at, latest.run_id, latest.attempt FROM staging_incidents i ' +
      'JOIN staging_runs root ON root.id=i.root_run_id JOIN staging_runs latest ON latest.id=i.latest_run_id ORDER BY i.opened_at DESC LIMIT 16',
    ).all(),
    ...Object.keys(stagingJobs).map((job) => db.prepare(
      "SELECT * FROM staging_runs WHERE job=? AND status='succeeded' AND run_mode IS NOT 'verify' ORDER BY started_at DESC, rowid DESC LIMIT 1",
    ).bind(job).first()),
  ]);
  const latest = Object.fromEntries(Object.keys(stagingJobs).map((job, index) => [job, snapshots[index] ? summary(snapshots[index]) : null]));
  return { runs: runs.results.map(summary), incidents: cases.results.map(summary), snapshot: latest.contestly, snapshots: latest };
}

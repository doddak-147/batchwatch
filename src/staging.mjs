import { minimumRecords } from './collector.mjs';
import { UserError } from './monitor.mjs';
import { stagingJobs } from './job-policies.mjs';

const completionTimeoutMs = 5 * 60_000;
const scenarios = ['healthy', 'layout', 'duplicate', 'error'];

function scheduledSlot(startedAt, { interval, offset }) {
  return Math.floor((startedAt - offset) / interval) * interval + offset;
}

function summary(run) {
  const { evidence_json, ...fields } = run;
  return {
    ...fields,
    evidence: evidence_json ? JSON.parse(evidence_json) : null,
    source_url: 'https://github.com/' + stagingJobs[run.job].repository + '/actions/runs/' + run.run_id + '/attempts/' + run.attempt,
  };
}

function validateCount(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 100000;
}

async function finishStaging(db, id, at, outcome) {
  const status = outcome.kind ? 'failed' : 'succeeded';
  const latest =
    "FROM staging_runs r WHERE r.id=? AND r.finished_at=? AND r.status=? AND NOT EXISTS (" +
    "SELECT 1 FROM staging_runs newer WHERE newer.job=r.job AND newer.finished_at IS NOT NULL AND " +
    "(newer.started_at>r.started_at OR (newer.started_at=r.started_at AND newer.rowid>r.rowid)))";
  const statements = [db.prepare(
    "UPDATE staging_runs SET finished_at=?, status=?, raw_count=?, unique_count=?, duplicate_count=?, failure_kind=?, evidence_json=? " +
    "WHERE id=? AND status='running'",
  ).bind(at, status, outcome.raw, outcome.unique, outcome.duplicates, outcome.kind, outcome.evidence ?? null, id)];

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

  if (event?.phase === 'start') {
    if (!(job === 'backup' ? ['healthy', 'error'] : scenarios).includes(event.scenario)) throw new UserError(400, '등록된 테스트 시나리오가 아닙니다.');
    if (previous && previous.scenario !== event.scenario) throw new UserError(409, '기존 실행의 시나리오와 다릅니다.');
    const expectedAt = trigger === 'schedule' ? scheduledSlot(at, stagingJobs[job]) : null;
    await db.prepare(
      "INSERT OR IGNORE INTO staging_runs (id, run_id, attempt, trigger, scenario, expected_at, started_at, status, job) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?)",
    ).bind(id, runId, attempt, trigger, event.scenario, expectedAt, at, job).run();
  } else {
    if (!['complete', 'error'].includes(event?.phase)) throw new UserError(400, '테스트 실행 이벤트를 확인해 주세요.');
    if (!previous) throw new UserError(409, '이 실행의 시작 기록을 먼저 보내 주세요.');
    let result = { kind: 'execution', raw: null, unique: null, duplicates: null };
    if (event.phase === 'complete' && job === 'backup') {
      const {
        expected_rows, restored_rows, integrity_ok, required_tables_ok, checksum_match,
      } = event;
      if (!validateCount(expected_rows) || expected_rows < 1 || !validateCount(restored_rows) ||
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
    } else if (event.phase === 'complete') {
      const { raw_count: raw, unique_count: unique } = event;
      if (!validateCount(raw) || !validateCount(unique) || unique > raw) throw new UserError(400, '수집 건수 값이 올바르지 않습니다.');
      const duplicates = raw - unique;
      const kind = unique < minimumRecords ? 'low_yield' : duplicates > 0 ? 'duplicates' : null;
      result = { kind, raw, unique, duplicates };
    }
    if (previous.status === 'running') {
      await finishStaging(db, id, at, result);
    } else if (previous.failure_kind !== result.kind || previous.raw_count !== result.raw || previous.unique_count !== result.unique || previous.evidence_json !== (result.evidence ?? null)) {
      throw new UserError(409, '이미 기록된 종료 이벤트와 결과가 다릅니다.');
    }
  }
  return summary(await db.prepare('SELECT * FROM staging_runs WHERE id=?').bind(id).first());
}

export async function closeInterruptedStaging(db, at) {
  const { results } = await db.prepare("SELECT id FROM staging_runs WHERE status='running' AND started_at<=? ORDER BY started_at LIMIT 20")
    .bind(at - completionTimeoutMs).all();
  for (const run of results) {
    await finishStaging(db, run.id, at, { kind: 'timeout', raw: null, unique: null, duplicates: null });
  }
}

export async function stagingStatus(db) {
  const [runs, cases, contestlySnapshot, backupSnapshot] = await Promise.all([
    db.prepare('SELECT * FROM staging_runs ORDER BY started_at DESC, rowid DESC LIMIT 16').all(),
    db.prepare(
      'SELECT i.*, root.started_at AS first_started_at, latest.run_id, latest.attempt FROM staging_incidents i ' +
      'JOIN staging_runs root ON root.id=i.root_run_id JOIN staging_runs latest ON latest.id=i.latest_run_id ORDER BY i.opened_at DESC LIMIT 16',
    ).all(),
    db.prepare("SELECT * FROM staging_runs WHERE job='contestly' AND status='succeeded' ORDER BY started_at DESC, rowid DESC LIMIT 1").first(),
    db.prepare("SELECT * FROM staging_runs WHERE job='backup' AND status='succeeded' ORDER BY started_at DESC, rowid DESC LIMIT 1").first(),
  ]);
  const snapshot = contestlySnapshot ? summary(contestlySnapshot) : null;
  return { runs: runs.results.map(summary), incidents: cases.results.map(summary), snapshot,
    snapshots: { contestly: snapshot, backup: backupSnapshot ? summary(backupSnapshot) : null } };
}

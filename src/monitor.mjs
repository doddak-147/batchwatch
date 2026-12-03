import { collect, fixtures, minimumRecords } from './collector.mjs';

export const scheduleIntervalMs = 15 * 60_000;
export const scheduleGraceMs = 45_000;
export const demoGraceMs = 5_000;
export const runTimeoutMs = 60_000;

export class UserError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function createMonitor(db, sources, now = Date.now) {
  const query = (sql, ...values) => db.prepare(sql).bind(...values);

  async function finishRun(id, result, at) {
    const status = result.kind ? 'failed' : 'succeeded';
    const changes = [query(
      "UPDATE runs SET status=?, finished_at=?, raw_count=?, unique_count=?, duplicate_count=?, failure_kind=?, log_json=? WHERE id=? AND status='running'",
      status, at, result.raw, result.unique, result.duplicates, result.kind, JSON.stringify(result.log), id,
    )];

    if (result.kind) {
      changes.push(query(
        "INSERT OR IGNORE INTO incidents (id, origin_run_id, latest_run_id, kind, state, opened_at, detected_after_ms) " +
        "SELECT 'run-' || id, id, id, failure_kind, 'open', finished_at, finished_at - started_at " +
        "FROM runs WHERE id=? AND status='failed' AND finished_at=? AND incident_id IS NULL", id, at,
      ));
      changes.push(query(
        "UPDATE incidents SET latest_run_id=? WHERE state='open' AND id IN " +
        "(SELECT incident_id FROM runs WHERE id=? AND status='failed' AND finished_at=?)", id, id, at,
      ));
    } else {
      for (const { external_id, title } of result.records) {
        changes.push(query(
          "INSERT OR IGNORE INTO contest_records (run_id, external_id, title) " +
          "SELECT id, ?, ? FROM runs WHERE id=? AND status='succeeded' AND finished_at=?",
          external_id, title, id, at,
        ));
      }
      changes.push(query(
        "UPDATE incidents SET latest_run_id=?, state='resolved', resolved_at=? WHERE state='open' AND id IN " +
        "(SELECT incident_id FROM runs WHERE id=? AND status='succeeded' AND finished_at=?)", id, at, id, at,
      ));
    }
    await db.batch(changes);
  }

  async function execute({ mode, trigger, id = crypto.randomUUID(), slotId = null, incidentId = null, parentId = null }) {
    const start = await query(
      "INSERT OR IGNORE INTO runs (id, slot_id, incident_id, parent_run_id, trigger, input_mode, status, started_at) " +
      "SELECT ?, ?, ?, ?, ?, ?, 'running', ? " +
      "WHERE (? IS NULL OR NOT EXISTS (SELECT 1 FROM incidents WHERE slot_id=?)) " +
      "AND (? IS NULL OR EXISTS (SELECT 1 FROM incidents WHERE id=? AND state='open'))",
      id, slotId, incidentId, parentId, trigger, mode, now(), slotId, slotId, incidentId, incidentId,
    ).run();
    if (!start.meta.changes) return null;

    let result;
    try {
      result = collect(mode, sources);
    } catch (error) {
      console.error('Fixture execution failed:', error);
      result = interruption('execution', '테스트 입력을 읽는 중 예외가 발생했습니다.');
    }
    await finishRun(id, result, now());
    return id;
  }

  function interruption(kind, message) {
    return {
      kind, raw: null, unique: null, duplicates: null, records: [],
      log: [{ level: 'error', stage: '작업 실행', message }],
    };
  }

  async function ensureStarted() {
    const initial = await query('SELECT id FROM job_settings WHERE id=1').first();
    if (!initial) {
      await query(
        "INSERT OR IGNORE INTO job_settings (id, input_mode, next_due_at) VALUES (1, 'healthy', ?)",
        now() + scheduleIntervalMs,
      ).run();
    }
    if (!await query("SELECT id FROM runs WHERE id='baseline'").first()) {
      await execute({ id: 'baseline', mode: 'healthy', trigger: 'baseline' });
    }
  }

  async function maintain() {
    await ensureStarted();
    const at = now();
    const settings = await query('SELECT input_mode, next_due_at FROM job_settings WHERE id=1').first();
    if (settings.next_due_at <= at) {
      const slotId = 'timer-' + settings.next_due_at;
      const deadline = settings.next_due_at + scheduleGraceMs;
      await db.batch([
        query('INSERT OR IGNORE INTO schedule_slots (id, scheduled_at, deadline_at, kind) VALUES (?, ?, ?, ?)',
          slotId, settings.next_due_at, deadline, 'timer'),
        query('UPDATE job_settings SET next_due_at=? WHERE id=1 AND next_due_at=?',
          settings.next_due_at + (Math.floor((at - settings.next_due_at) / scheduleIntervalMs) + 1) * scheduleIntervalMs, settings.next_due_at),
      ]);
    }

    const due = await query(
      "SELECT id FROM schedule_slots WHERE kind='timer' AND scheduled_at<=? AND deadline_at>? " +
      "AND NOT EXISTS (SELECT 1 FROM runs WHERE slot_id=schedule_slots.id) " +
      "ORDER BY scheduled_at LIMIT 4", at, at,
    ).all();
    for (const slot of due.results) {
      await execute({ mode: settings.input_mode, trigger: 'scheduled', slotId: slot.id });
    }

    await query(
      "INSERT OR IGNORE INTO incidents (id, slot_id, kind, state, opened_at, detected_after_ms) " +
      "SELECT 'miss-' || id, id, 'missing', 'open', ?, ? - deadline_at FROM schedule_slots " +
      "WHERE deadline_at<=? AND NOT EXISTS (SELECT 1 FROM runs WHERE slot_id=schedule_slots.id) " +
      "AND NOT EXISTS (SELECT 1 FROM incidents WHERE slot_id=schedule_slots.id)", at, at, at,
    ).run();

    const interrupted = await query("SELECT id FROM runs WHERE status='running' AND started_at<=? LIMIT 20", at - runTimeoutMs).all();
    for (const run of interrupted.results) {
      await finishRun(run.id, interruption('timeout', '60초 안에 실행 완료 신호를 받지 못했습니다.'), at);
    }
  }

  async function dashboard() {
    await maintain();
    const [settings, runs, incidents, snapshot, count, pending] = await Promise.all([
      query('SELECT input_mode, next_due_at FROM job_settings WHERE id=1').first(),
      query('SELECT * FROM runs ORDER BY started_at DESC, rowid DESC LIMIT 30').all(),
      query("SELECT * FROM incidents ORDER BY state='open' DESC, opened_at DESC, rowid DESC LIMIT 30").all(),
      query("SELECT id, finished_at, unique_count FROM runs WHERE status='succeeded' ORDER BY finished_at DESC, rowid DESC LIMIT 1").first(),
      query("SELECT COUNT(*) AS total FROM incidents WHERE state='open'").first(),
      query(
        "SELECT deadline_at FROM schedule_slots WHERE kind='demo' " +
        "AND NOT EXISTS (SELECT 1 FROM incidents WHERE slot_id=schedule_slots.id) ORDER BY deadline_at LIMIT 1",
      ).first(),
    ]);
    let records = [];
    if (snapshot) {
      const stored = await query('SELECT external_id, title FROM contest_records WHERE run_id=? ORDER BY external_id', snapshot.id).all();
      records = stored.results;
    }
    return {
      settings, open_count: count.total, pending_demo_until: pending?.deadline_at ?? null,
      runs: runs.results.map(({ log_json, ...run }) => ({ ...run, log: JSON.parse(log_json) })),
      incidents: incidents.results, snapshot: snapshot ? { ...snapshot, records } : null,
      minimum_records: minimumRecords, now: now(),
    };
  }

  async function runScenario(mode) {
    await ensureStarted();
    if (mode === 'missing') {
      const at = now();
      const id = crypto.randomUUID();
      await query(
        "INSERT INTO schedule_slots (id, scheduled_at, deadline_at, kind) VALUES (?, ?, ?, 'demo')",
        id, at, at + demoGraceMs,
      ).run();
      return { slot_id: id };
    }
    if (!Object.hasOwn(fixtures, mode)) throw new UserError(400, '등록된 테스트 입력을 선택하세요.');
    await query('UPDATE job_settings SET input_mode=? WHERE id=1', mode).run();
    return { run_id: await execute({ mode, trigger: 'manual' }) };
  }

  async function restoreInput() {
    await ensureStarted();
    await query("UPDATE job_settings SET input_mode='healthy' WHERE id=1").run();
    return { input_mode: 'healthy' };
  }

  async function retryIncident(incidentId) {
    const incident = await query('SELECT state, latest_run_id FROM incidents WHERE id=?', incidentId).first();
    if (!incident) throw new UserError(404, '해당 장애 기록을 찾을 수 없습니다.');
    if (incident.state !== 'open') throw new UserError(409, '이미 복구가 검증된 장애입니다.');
    const settings = await query('SELECT input_mode FROM job_settings WHERE id=1').first();
    const id = await execute({
      mode: settings.input_mode, trigger: 'retry', incidentId, parentId: incident.latest_run_id,
    });
    if (!id) throw new UserError(409, '이미 재실행 중이거나 해결된 장애입니다.');
    return { run_id: id };
  }

  async function runDetails(id) {
    const run = await query('SELECT * FROM runs WHERE id=?', id).first();
    if (!run) throw new UserError(404, '실행 기록을 찾을 수 없습니다.');
    const { log_json, ...fields } = run;
    return { ...fields, log: JSON.parse(log_json) };
  }

  return { maintain, dashboard, runScenario, restoreInput, retryIncident, runDetails };
}

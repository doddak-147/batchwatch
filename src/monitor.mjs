import { collect, fixtures, minimumRecords } from './collector.mjs';

export const scheduleIntervalMs = 15 * 60_000;
export const scheduleGraceMs = 10 * 60_000;
export const operationsScope = 'operations';
const maxSlotsPerCheck = 96;
export const demoGraceMs = 5_000;
export const runTimeoutMs = 60_000;
export const fallbackMinAgeMs = 7 * 60_000;
export const fallbackLookbackMs = 75 * 60_000;
export const demoRetryDelays = [3_000, 8_000];
const operationalRetryDelays = [30_000, 120_000];
const connectionErrors = new Set(['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);

export function isScheduledCheck(trigger) {
  return ['schedule', 'timer', 'systemd', 'fallback', 'local'].includes(trigger);
}

export class UserError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function createMonitor(db, sources, now = Date.now, scope = operationsScope, collectInput = collect) {
  const operational = scope === operationsScope;
  const query = (sql, ...values) => db.prepare(sql).bind(...values);
  const retryDelays = operational ? operationalRetryDelays : demoRetryDelays;

  async function finishRun(id, result, at, autoRetryNumber = null) {
    const status = result.kind ? 'failed' : 'succeeded';
    const retryReason = result.retryReason ?? null;
    const retryDelay = retryReason && retryDelays[autoRetryNumber ?? 0];
    const retryDueAt = retryDelay ? at + retryDelay : null;
    const changes = [query(
      "UPDATE runs SET status=?, finished_at=?, raw_count=?, unique_count=?, duplicate_count=?, failure_kind=?, log_json=? WHERE id=? AND scope=? AND status='running'",
      status, at, result.raw, result.unique, result.duplicates, result.kind, JSON.stringify(result.log), id, scope,
    )];

    if (result.kind) {
      changes.push(query(
        "INSERT OR IGNORE INTO incidents (id, origin_run_id, latest_run_id, kind, state, opened_at, detected_after_ms, scope, retry_reason, retry_due_at) " +
        "SELECT 'run-' || id, id, id, failure_kind, 'open', finished_at, finished_at - started_at, scope, ?, ? " +
        "FROM runs WHERE id=? AND status='failed' AND finished_at=? AND incident_id IS NULL AND scope=?", retryReason, retryDueAt, id, at, scope,
      ));
      changes.push(query(
        "UPDATE incidents SET latest_run_id=?, retry_attempts=MAX(retry_attempts, COALESCE(?,0)), retry_reason=COALESCE(?,retry_reason), " +
        "retry_due_at=CASE WHEN ? IS NULL OR MAX(retry_attempts,COALESCE(?,0))>=? THEN NULL " +
        "WHEN ? IS NULL THEN MIN(COALESCE(retry_due_at,?),?) ELSE ? END WHERE state='open' AND id IN " +
        "(SELECT incident_id FROM runs WHERE id=? AND status='failed' AND finished_at=? AND scope=?)",
        id, autoRetryNumber, retryReason, retryDueAt, autoRetryNumber, retryDelays.length, autoRetryNumber,
        retryDueAt, retryDueAt, retryDueAt, id, at, scope,
      ));
    } else {
      for (const { external_id, title } of result.records) {
        changes.push(query(
          "INSERT OR IGNORE INTO contest_records (run_id, external_id, title) " +
          "SELECT id, ?, ? FROM runs WHERE id=? AND status='succeeded' AND finished_at=? AND scope=?",
          external_id, title, id, at, scope,
        ));
      }
      changes.push(query(
        "UPDATE incidents SET latest_run_id=?, state='resolved', resolved_at=?, retry_due_at=NULL, " +
        "retry_attempts=MAX(retry_attempts,COALESCE(?,0)) WHERE state='open' AND id IN " +
        "(SELECT incident_id FROM runs WHERE id=? AND status='succeeded' AND finished_at=? AND scope=?)",
        id, at, autoRetryNumber, id, at, scope,
      ));
    }
    await db.batch(changes);
  }

  async function execute({
    mode, trigger, id = crypto.randomUUID(), slotId = null, incidentId = null, parentId = null,
    monitorTrigger = null, autoRetryNumber = null,
  }) {
    const at = now();
    const start = await query(
      "INSERT OR IGNORE INTO runs (id, slot_id, incident_id, parent_run_id, trigger, input_mode, status, started_at, scope, monitor_trigger, auto_retry_number) " +
      "SELECT ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ? " +
      "WHERE (? IS NULL OR NOT EXISTS (SELECT 1 FROM incidents WHERE slot_id=? AND id IS NOT ?)) " +
      "AND (? IS NULL OR EXISTS (SELECT 1 FROM incidents WHERE id=? AND scope=? AND state='open' AND latest_run_id IS ? " +
      "AND (? IS NULL OR (retry_attempts+1=? AND retry_due_at<=?))))",
      id, slotId, incidentId, parentId, trigger, mode, at, scope, monitorTrigger, autoRetryNumber,
      slotId, slotId, incidentId, incidentId, incidentId, scope, parentId, autoRetryNumber, autoRetryNumber, at,
    ).run();
    if (!start.meta.changes) return null;

    let result;
    try {
      result = await collectInput(mode, sources);
    } catch (error) {
      if (connectionErrors.has(error?.cause?.code ?? error?.code)) {
        result = { ...interruption('execution', '일시적인 원본 연결 오류가 발생했습니다.'), retryReason: 'connection' };
      } else {
        console.error('Fixture execution failed:', error);
        result = interruption('execution', '테스트 입력을 읽는 중 예외가 발생했습니다.');
      }
    }
    await finishRun(id, result, now(), autoRetryNumber);
    return id;
  }

  function interruption(kind, message) {
    return {
      kind, raw: null, unique: null, duplicates: null, records: [],
      log: [{ level: 'error', stage: '작업 실행', message }],
    };
  }

  async function ensureStarted() {
    const settings = await query('SELECT scope FROM monitor_settings WHERE scope=?', scope).first();
    if (!settings) {
      const due = operational ? (Math.floor(now() / scheduleIntervalMs) + 1) * scheduleIntervalMs : null;
      await query(
        "INSERT OR IGNORE INTO monitor_settings (scope, input_mode, next_due_at) VALUES (?, 'healthy', ?)", scope, due,
      ).run();
    }
    if (!await query("SELECT id FROM runs WHERE scope=? AND trigger='baseline' LIMIT 1", scope).first()) {
      let id = 'baseline';
      if (!operational) {
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(scope));
        id += '-' + Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
      }
      await execute({ id, mode: 'healthy', trigger: 'baseline' });
    }
  }

  async function workScheduledSlots(at, monitorTrigger) {
    const { input_mode, next_due_at } = await query(
      'SELECT input_mode, next_due_at FROM monitor_settings WHERE scope=?', scope,
    ).first();
    if (next_due_at <= at) {
      const count = Math.min(maxSlotsPerCheck, Math.floor((at - next_due_at) / scheduleIntervalMs) + 1);
      await db.batch([
        query(
          "WITH RECURSIVE due(starts, n) AS (SELECT ?, 1 UNION ALL SELECT starts+?, n+1 FROM due WHERE n<?) " +
          "INSERT OR IGNORE INTO schedule_slots (id, scheduled_at, deadline_at, kind, scope) " +
          "SELECT 'timer-' || starts, starts, starts+?, 'timer', ? FROM due",
          next_due_at, scheduleIntervalMs, count, scheduleGraceMs, scope,
        ),
        query('UPDATE monitor_settings SET next_due_at=? WHERE scope=? AND next_due_at=?',
          next_due_at + count * scheduleIntervalMs, scope, next_due_at),
      ]);
    }

    if (!isScheduledCheck(monitorTrigger)) return;
    const fallback = monitorTrigger === 'fallback';
    const due = await query(
      "SELECT s.id, i.id AS incident_id, i.latest_run_id FROM schedule_slots s LEFT JOIN incidents i ON i.slot_id=s.id " +
      "WHERE s.scope=? AND s.kind='timer' AND s.scheduled_at<=? " +
      "AND ((?=0 AND s.deadline_at>? AND i.id IS NULL) OR (?=1 AND s.scheduled_at>=? AND (i.id IS NULL OR i.state='open'))) " +
      "AND NOT EXISTS (SELECT 1 FROM runs WHERE slot_id=s.id) ORDER BY s.scheduled_at LIMIT 6",
      scope, fallback ? at - fallbackMinAgeMs : at, Number(fallback), at, Number(fallback), at - fallbackLookbackMs,
    ).all();
    for (const slot of due.results) {
      await execute({
        mode: input_mode, trigger: 'scheduled', slotId: slot.id, monitorTrigger,
        incidentId: slot.incident_id, parentId: slot.latest_run_id,
      });
    }
  }

  async function processRetries(at) {
    const due = await query(
      "SELECT i.id, i.latest_run_id, i.retry_attempts, settings.input_mode FROM incidents i " +
      "JOIN monitor_settings settings ON settings.scope=i.scope WHERE i.scope=? AND i.state='open' " +
      "AND i.retry_due_at<=? ORDER BY i.retry_due_at LIMIT 10", scope, at,
    ).all();
    for (const item of due.results) {
      await execute({
        mode: item.input_mode, trigger: 'retry', incidentId: item.id,
        parentId: item.latest_run_id, autoRetryNumber: item.retry_attempts + 1,
      });
    }
  }

  async function maintain(monitorTrigger = 'local') {
    await ensureStarted();
    const at = now();
    if (operational) await workScheduledSlots(at, monitorTrigger);

    await query(
      "INSERT OR IGNORE INTO incidents (id, slot_id, kind, state, opened_at, detected_after_ms, scope) " +
      "SELECT 'miss-' || id, id, 'missing', 'open', ?, ? - deadline_at, scope FROM schedule_slots " +
      "WHERE scope=? AND deadline_at<=? AND NOT EXISTS (SELECT 1 FROM runs WHERE slot_id=schedule_slots.id) " +
      "AND NOT EXISTS (SELECT 1 FROM incidents WHERE slot_id=schedule_slots.id)", at, at, scope, at,
    ).run();

    const interrupted = await query(
      "SELECT id, auto_retry_number FROM runs WHERE scope=? AND status='running' AND started_at<=? LIMIT 20", scope, at - runTimeoutMs,
    ).all();
    for (const run of interrupted.results) {
      await finishRun(run.id, interruption('timeout', '60초 안에 실행 완료 신호를 받지 못했습니다.'), at, run.auto_retry_number);
    }
    if (!operational || isScheduledCheck(monitorTrigger)) await processRetries(at);
  }

  async function dashboard() {
    const [settings, runs, incidents, snapshot, count, pending] = await Promise.all([
      query('SELECT input_mode, next_due_at FROM monitor_settings WHERE scope=?', scope).first(),
      query('SELECT * FROM runs WHERE scope=? ORDER BY started_at DESC, rowid DESC LIMIT 30', scope).all(),
      query("SELECT * FROM incidents WHERE scope=? ORDER BY state='open' DESC, opened_at DESC, rowid DESC LIMIT 30", scope).all(),
      query("SELECT id, finished_at, unique_count FROM runs WHERE scope=? AND status='succeeded' ORDER BY finished_at DESC, rowid DESC LIMIT 1", scope).first(),
      query("SELECT COUNT(*) AS total FROM incidents WHERE scope=? AND state='open'", scope).first(),
      query(
        "SELECT deadline_at FROM schedule_slots WHERE scope=? AND kind='demo' " +
        "AND NOT EXISTS (SELECT 1 FROM incidents WHERE slot_id=schedule_slots.id) ORDER BY deadline_at LIMIT 1", scope,
      ).first(),
    ]);
    let records = [];
    if (snapshot) {
      const stored = await query('SELECT external_id, title FROM contest_records WHERE run_id=? ORDER BY external_id', snapshot.id).all();
      records = stored.results;
    }
    return {
      settings, open_count: count.total, pending_demo_until: pending?.deadline_at ?? null,
      runs: runs.results.map(({ scope: owner, log_json, ...run }) => ({ ...run, log: JSON.parse(log_json) })),
      incidents: incidents.results.map(({ scope: owner, ...incident }) => incident), snapshot: snapshot ? { ...snapshot, records } : null,
      minimum_records: minimumRecords, now: now(),
    };
  }

  async function runScenario(mode) {
    await ensureStarted();
    if (mode === 'missing') {
      const at = now();
      const id = crypto.randomUUID();
      await query(
        "INSERT INTO schedule_slots (id, scheduled_at, deadline_at, kind, scope) VALUES (?, ?, ?, 'demo', ?)",
        id, at, at + demoGraceMs, scope,
      ).run();
      return { slot_id: id };
    }
    if (!Object.hasOwn(fixtures, mode)) throw new UserError(400, '등록된 테스트 입력을 선택하세요.');
    await query('UPDATE monitor_settings SET input_mode=? WHERE scope=?', mode, scope).run();
    return { run_id: await execute({ mode, trigger: 'manual' }) };
  }

  async function restoreInput() {
    await ensureStarted();
    await query("UPDATE monitor_settings SET input_mode='healthy' WHERE scope=?", scope).run();
    return { input_mode: 'healthy' };
  }

  async function retryIncident(incidentId) {
    const incident = await query('SELECT state, latest_run_id FROM incidents WHERE id=? AND scope=?', incidentId, scope).first();
    if (!incident) throw new UserError(404, '해당 장애 기록을 찾을 수 없습니다.');
    if (incident.state !== 'open') throw new UserError(409, '이미 복구가 검증된 장애입니다.');
    const settings = await query('SELECT input_mode FROM monitor_settings WHERE scope=?', scope).first();
    const id = await execute({
      mode: settings.input_mode, trigger: 'retry', incidentId, parentId: incident.latest_run_id,
    });
    if (!id) throw new UserError(409, '이미 재실행 중이거나 해결된 장애입니다.');
    return { run_id: id };
  }

  async function runDetails(id) {
    const run = await query('SELECT * FROM runs WHERE id=? AND scope=?', id, scope).first();
    if (!run) throw new UserError(404, '실행 기록을 찾을 수 없습니다.');
    const { scope: owner, log_json, ...fields } = run;
    return { ...fields, log: JSON.parse(log_json) };
  }

  return { ensureStarted, maintain, dashboard, runScenario, restoreInput, retryIncident, runDetails };
}

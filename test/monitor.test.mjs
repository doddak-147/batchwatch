import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, mkdtemp, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, test } from 'node:test';
import { SignJWT, generateKeyPair } from 'jose';
import { loadMigrations, openLocalDatabase } from '../src/local-db.mjs';
import { verifyScheduler } from '../src/scheduler-auth.mjs';
import { normalizePublicCollection, storePublicCollection } from '../src/contestly-public.mjs';
import { collect } from '../src/collector.mjs';
import { purgeExpiredSessions } from '../src/sessions.mjs';
import { closeInterruptedStaging, recordStaging, stagingStatus } from '../src/staging.mjs';
import { recentAlerts, stagingTimeline } from '../src/incident-feed.mjs';
import { readReportDetails, readSevenDayReport, summarizeSchedule } from '../src/operating-report.mjs';
import { dayMs } from '../src/job-policies.mjs';
import { createMonitor, demoGraceMs, demoRetryDelays, fallbackMinAgeMs, runTimeoutMs, scheduleGraceMs, scheduleIntervalMs } from '../src/monitor.mjs';

const read = (name) => readFile(new URL('../' + name, import.meta.url), 'utf8');
const schema = await loadMigrations();
const sources = { healthy: await read('fixtures/contestly.html'), layout: await read('fixtures/contestly-layout.html') };
let httpWorker;

before(async () => {
  await import('../scripts/build.mjs');
  httpWorker = (await import('../dist/server/index.js')).default;
});

async function testMonitor(context) {
  let at = 1_800_000_000_000;
  const db = openLocalDatabase(':memory:', schema);
  context.after(() => db.close());
  const monitor = createMonitor(db, sources, () => at);
  await monitor.ensureStarted();
  return { db, monitor, advance: (ms) => { at += ms; }, time: () => at };
}

test('preserves the last verified data when the listing structure changes', async (context) => {
  const { monitor } = await testMonitor(context);
  const initial = await monitor.dashboard();
  assert.equal(initial.snapshot.unique_count, 6);
  assert.equal(initial.snapshot.records.length, 6);
  const { run_id } = await monitor.runScenario('layout');
  const outcome = await monitor.dashboard();
  assert.equal(outcome.runs[0].id, run_id);
  assert.equal(outcome.runs[0].status, 'failed');
  assert.equal(outcome.runs[0].raw_count, 0);
  assert.equal(outcome.incidents[0].kind, 'low_yield');
  assert.equal(outcome.open_count, 1);
  assert.deepEqual(outcome.snapshot, initial.snapshot);
});

test('opens a single incident, keeps it during a failed retry and closes it after recovery', async (context) => {
  const { monitor, advance } = await testMonitor(context);
  await monitor.runScenario('layout');
  const [incident] = (await monitor.dashboard()).incidents;
  advance(1);
  const failed = await monitor.retryIncident(incident.id);
  const afterFailure = await monitor.dashboard();
  assert.equal(afterFailure.incidents.length, 1);
  assert.equal(afterFailure.incidents[0].state, 'open');
  assert.equal(afterFailure.incidents[0].latest_run_id, failed.run_id);
  await monitor.restoreInput();
  assert.equal((await monitor.dashboard()).open_count, 1);
  advance(1);
  const recovered = await monitor.retryIncident(incident.id);
  const afterRecovery = await monitor.dashboard();
  assert.equal(afterRecovery.open_count, 0);
  assert.equal(afterRecovery.incidents[0].state, 'resolved');
  assert.equal(afterRecovery.incidents[0].latest_run_id, recovered.run_id);
  assert.equal(afterRecovery.snapshot.id, recovered.run_id);
  const run = await monitor.runDetails(recovered.run_id);
  assert.equal(run.parent_run_id, failed.run_id);
  assert.equal(run.duplicate_count, 0);
  assert.equal(run.unique_count, 6);
  await assert.rejects(monitor.retryIncident(incident.id), (error) => error.status === 409);
});

test('records failed responses and duplicate IDs while retaining the snapshot', async (context) => {
  const { monitor } = await testMonitor(context);
  const initial = await monitor.dashboard();
  const response = await monitor.runScenario('error');
  const duplicate = await monitor.runScenario('duplicate');
  const state = await monitor.dashboard();
  assert.equal(state.open_count, 2);
  assert.deepEqual(new Set(state.incidents.map(({ kind }) => kind)), new Set(['execution', 'duplicates']));
  assert.equal((await monitor.runDetails(response.run_id)).raw_count, null);
  const repeated = await monitor.runDetails(duplicate.run_id);
  assert.equal(repeated.raw_count, 7);
  assert.equal(repeated.unique_count, 6);
  assert.equal(repeated.duplicate_count, 1);
  assert.deepEqual(state.snapshot, initial.snapshot);
});

test('detects a missing signal once after the grace period and links a recovery run', async (context) => {
  const { monitor, advance, time } = await testMonitor(context);
  await monitor.runScenario('missing');
  assert.equal((await monitor.dashboard()).pending_demo_until, time() + demoGraceMs);
  advance(demoGraceMs - 1);
  assert.equal((await monitor.dashboard()).open_count, 0);
  advance(2);
  await Promise.all([monitor.maintain(), monitor.maintain()]);
  const missing = await monitor.dashboard();
  assert.equal(missing.open_count, 1);
  assert.equal(missing.pending_demo_until, null);
  const [incident] = missing.incidents;
  assert.equal(incident.kind, 'missing');
  assert.equal(incident.origin_run_id, null);
  assert.equal(incident.detected_after_ms, 1);
  await monitor.retryIncident(incident.id);
  assert.equal((await monitor.dashboard()).open_count, 0);
});

test('claims a scheduled task once during concurrent checks and reports late slots', async (context) => {
  const { monitor, advance, time } = await testMonitor(context);
  const initial = await monitor.dashboard();
  advance(initial.settings.next_due_at - time());
  await Promise.all([monitor.maintain(), monitor.maintain()]);
  const ran = await monitor.dashboard();
  assert.equal(ran.runs.filter((run) => run.trigger === 'scheduled').length, 1);
  assert.equal(ran.settings.next_due_at, initial.settings.next_due_at + scheduleIntervalMs);
  advance(scheduleIntervalMs * 4 + scheduleGraceMs + 16);
  await Promise.all([monitor.maintain(), monitor.maintain()]);
  const delayed = await monitor.dashboard();
  const missed = delayed.incidents.filter((item) => item.kind === 'missing');
  assert.equal(missed.length, 4);
  assert.ok(missed.some((item) => item.detected_after_ms === 16));
});

test('allows only one concurrent retry that resolves the same incident', async (context) => {
  const { monitor } = await testMonitor(context);
  await monitor.runScenario('error');
  const [incident] = (await monitor.dashboard()).incidents;
  await monitor.restoreInput();
  const results = await Promise.allSettled([monitor.retryIncident(incident.id), monitor.retryIncident(incident.id)]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.find((result) => result.status === 'rejected').reason.status, 409);
  assert.equal((await monitor.dashboard()).runs.filter((run) => run.incident_id === incident.id).length, 1);
});

test('backs off retryable errors, exhausts the two-attempt budget and preserves the snapshot', async (context) => {
  const { db, time, advance } = await testMonitor(context);
  const demo = createMonitor(db, sources, time, 'retry-demo');
  await demo.ensureStarted();
  const initial = await demo.dashboard();
  await demo.runScenario('error');
  let dashboard = await demo.dashboard();
  assert.equal(dashboard.incidents[0].retry_due_at, time() + demoRetryDelays[0]);
  assert.equal(dashboard.incidents[0].retry_reason, 'http_503');

  advance(demoRetryDelays[0] - 1);
  await demo.maintain();
  assert.equal((await demo.dashboard()).runs.length, 2);
  advance(1);
  await Promise.all([demo.maintain(), demo.maintain()]);
  dashboard = await demo.dashboard();
  assert.equal(dashboard.runs.length, 3);
  assert.equal(dashboard.incidents[0].retry_due_at, time() + demoRetryDelays[1]);
  assert.equal(dashboard.incidents[0].retry_attempts, 1);
  advance(demoRetryDelays[1]);
  await Promise.all([demo.maintain(), demo.maintain()]);
  advance(60_000);
  await demo.maintain();
  dashboard = await demo.dashboard();
  assert.equal(dashboard.incidents.length, 1);
  assert.equal(dashboard.open_count, 1);
  assert.equal(dashboard.incidents[0].retry_due_at, null);
  assert.equal(dashboard.incidents[0].retry_attempts, 2);
  assert.deepEqual(dashboard.runs.filter((run) => run.auto_retry_number).map((run) => run.auto_retry_number), [2, 1]);
  assert.deepEqual(dashboard.snapshot, initial.snapshot);
});

test('retries a temporary connection error and counts recovery in the original scheduled slot', async (context) => {
  const { db, time, advance } = await testMonitor(context);
  const { runOperationsTick } = await import('../dist/server/index.js');
  await runOperationsTick(db, 'local', time);
  let fail = true;
  const monitor = createMonitor(db, sources, time, 'operations', (mode, input) => {
    if (fail) throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    return collect(mode, input);
  });
  const due = (await monitor.dashboard()).settings.next_due_at;
  advance(due - time());
  await monitor.maintain('schedule');
  const [firstCase] = (await monitor.dashboard()).incidents;
  assert.equal(firstCase.retry_reason, 'connection');
  assert.equal(firstCase.retry_due_at, time() + 30_000);
  fail = false;
  advance(firstCase.retry_due_at - time());
  await monitor.maintain('fallback');
  const final = await monitor.dashboard();
  assert.equal(final.incidents[0].id, firstCase.id);
  assert.equal(final.incidents[0].state, 'resolved');
  assert.equal(final.runs[0].auto_retry_number, 1);
  const report = await readSevenDayReport(db, time());
  assert.equal(report.jobs[0].on_time, 1);
  assert.equal(report.jobs[0].evaluated, 1);
  assert.equal(report.jobs[0].recovery_count, 1);
});

test('uses the backup scheduler for missed slots and does not repeat work the primary scheduler claimed', async (context) => {
  const { db, time, advance, monitor } = await testMonitor(context);
  const { runOperationsTick } = await import('../dist/server/index.js');
  await runOperationsTick(db, 'github-actions', time, { trigger: 'workflow_dispatch', runId: '401' });
  const due = (await monitor.dashboard()).settings.next_due_at;
  advance(due - time() + scheduleGraceMs + 1);
  await runOperationsTick(db, 'github-actions', time, { trigger: 'workflow_dispatch', runId: '402' });
  assert.equal((await readSevenDayReport(db, time())).jobs[0].missed, 1);
  await runOperationsTick(db, 'fallback', time, { trigger: 'fallback' });
  let dashboard = await monitor.dashboard();
  assert.equal(dashboard.incidents[0].state, 'resolved');
  assert.equal(dashboard.runs[0].monitor_trigger, 'fallback');
  assert.equal((await readSevenDayReport(db, time())).jobs[0].late, 1);

  advance(due + scheduleIntervalMs + fallbackMinAgeMs - time());
  await Promise.all([
    runOperationsTick(db, 'github-actions', time, { trigger: 'schedule', runId: '403' }),
    runOperationsTick(db, 'fallback', time, { trigger: 'fallback' }),
  ]);
  dashboard = await monitor.dashboard();
  assert.equal(dashboard.runs.filter((run) => run.trigger === 'scheduled').length, 2);
  const report = await readSevenDayReport(db, time());
  assert.equal(report.jobs[0].on_time, 1);
  assert.equal(report.jobs[0].late, 1);
});

test('permits the backup scheduler mutation for the configured Sites principal only', async (context) => {
  const { db } = await testMonitor(context);
  const owner = 'owner@example.test';
  const call = (mode, email) => httpWorker.fetch(new Request('https://batchwatch.example/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(email ? { 'oai-authenticated-user-id': 'site-user', 'oai-authenticated-user-email': email } : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'batchwatch_scheduled_check', arguments: { mode } },
    }),
  }), { DB: db, BATCHWATCH_SCHEDULER_OWNER_EMAIL: owner }).then((response) => response.json());
  for (const email of [null, 'visitor@example.test']) {
    assert.equal((await call('run', email)).result.isError, true);
  }
  assert.equal(JSON.parse((await call('status', owner)).result.content[0].text).status, 'ready');
  assert.equal(await db.prepare('SELECT * FROM monitor_fallback_heartbeat').first(), null);
  assert.equal(JSON.parse((await call('run', owner)).result.content[0].text).status, 'checked');
  assert.ok(await db.prepare('SELECT checked_at FROM monitor_fallback_heartbeat').first());
});

test('reports an unfinished run when its execution timeout is reached', async (context) => {
  const { monitor, db, time, advance } = await testMonitor(context);
  await monitor.dashboard();
  await db.prepare(
    "INSERT INTO runs (id,trigger,input_mode,status,started_at) VALUES ('unfinished','manual','healthy','running',?)",
  ).bind(time()).run();
  advance(runTimeoutMs);
  await monitor.maintain();
  const state = await monitor.dashboard();
  assert.equal(state.incidents[0].kind, 'timeout');
  assert.equal(state.runs[0].status, 'failed');
  assert.equal(state.snapshot.id, 'baseline');
});

test('retains records and logs after reopening the SQLite file', async (context) => {
  const folder = await mkdtemp(join(tmpdir(), 'batchwatch-'));
  const path = join(folder, 'monitor.sqlite');
  context.after(async () => {
    for (const file of [path, path + '-wal', path + '-shm']) await rm(file, { force: true });
    await rmdir(folder);
  });
  const first = openLocalDatabase(path, schema);
  const initial = createMonitor(first, sources);
  const { run_id } = await initial.runScenario('layout');
  first.close();
  const reopened = openLocalDatabase(path, schema);
  try {
    const monitor = createMonitor(reopened, sources);
    assert.equal((await monitor.dashboard()).open_count, 1);
    assert.equal((await monitor.runDetails(run_id)).log.at(-1).stage, '스냅샷 보호');
    assert.equal((await monitor.dashboard()).snapshot.unique_count, 6);
  } finally {
    reopened.close();
  }
});


function browserRequest(db) {
  let cookie;
  const request = async (path, options = {}) => {
    const headers = new Headers(options.headers);
    if (cookie) headers.set('Cookie', cookie);
    const response = await httpWorker.fetch(new Request('https://batchwatch.example' + path, { ...options, headers }), { DB: db });
    if (response.headers.has('Set-Cookie')) cookie = response.headers.get('Set-Cookie').split(';')[0];
    return response;
  };
  return {
    request,
    post: (path, content = {}) => request(path, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://batchwatch.example' }, body: JSON.stringify(content),
    }),
    dashboard: async () => (await request('/api/dashboard')).json(),
    getCookie: () => cookie,
  };
}

test('serves the built dashboard and rejects invalid or cross-origin requests', async (context) => {
  const { db } = await testMonitor(context);
  const { request, post, dashboard } = browserRequest(db);
  assert.match(await (await request('/')).text(), /작업 운영 현황/);
  assert.match(await (await request('/app.js')).text(), /scenario-form/);
  assert.equal((await request('/api/health')).status, 200);
  assert.equal((await request('/api/monitor/health')).status, 503);
  await db.prepare("INSERT INTO monitor_heartbeat VALUES (1, ?, 'github-actions')").bind(Date.now()).run();
  await db.prepare("INSERT INTO monitor_check_origins VALUES ('workflow_dispatch', ?, '123')").bind(Date.now()).run();
  assert.equal((await request('/api/monitor/health')).status, 503);
  await db.prepare("INSERT INTO monitor_check_origins VALUES ('schedule', ?, '124')").bind(Date.now() - 31 * 60_000).run();
  const stale = await request('/api/monitor/health');
  assert.equal(stale.status, 503);
  assert.equal((await stale.json()).status, 'stale');
  await db.prepare("UPDATE monitor_check_origins SET checked_at=? WHERE trigger='schedule'").bind(Date.now()).run();
  const healthy = await request('/api/monitor/health');
  assert.equal(healthy.status, 200);
  assert.equal((await healthy.json()).status, 'healthy');
  assert.equal((await request('/api/dashboard')).status, 401);
  assert.equal((await request('/api/demo/session', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://other.example' }, body: '{}',
  })).status, 403);
  assert.equal((await request('/api/monitor/tick', { method: 'POST' })).status, 401);
  assert.equal((await post('/api/staging/events', { phase: 'start' })).status, 401);
  const session = await post('/api/demo/session');
  assert.match(session.headers.get('Set-Cookie'), /HttpOnly; SameSite=Lax; Secure/);
  assert.equal((await post('/api/demo', { mode: 'invalid' })).status, 400);
  const run = await post('/api/demo', { mode: 'layout' });
  assert.equal(run.status, 201);
  const { run_id } = await run.json();
  assert.equal((await (await request('/api/runs/' + run_id)).json()).raw_count, 0);
  assert.equal((await request('/api/runs/unknown')).status, 404);
  assert.equal((await dashboard()).open_count, 1);
});

test('isolates visitor writes and logs and resets only the calling browser', async (context) => {
  const { db } = await testMonitor(context);
  const first = browserRequest(db);
  const other = browserRequest(db);
  await Promise.all([first.post('/api/demo/session'), other.post('/api/demo/session')]);
  const { run_id } = await (await first.post('/api/demo', { mode: 'layout' })).json();
  const a = await first.dashboard();
  assert.equal(a.open_count, 1);
  assert.equal((await other.dashboard()).settings.input_mode, 'healthy');
  assert.equal((await other.request('/api/runs/' + run_id)).status, 404);
  assert.equal((await other.post('/api/incidents/' + a.incidents[0].id + '/retry')).status, 404);
  await other.post('/api/demo', { mode: 'error' });
  const oldCookie = first.getCookie();
  await first.post('/api/demo/reset');
  assert.notEqual(first.getCookie(), oldCookie);
  assert.equal((await first.dashboard()).open_count, 0);
  assert.equal((await first.request('/api/runs/' + run_id)).status, 404);
  assert.equal((await other.dashboard()).open_count, 1);
  const rejected = await httpWorker.fetch(new Request('https://batchwatch.example/api/dashboard', { headers: { Cookie: oldCookie } }), { DB: db });
  assert.equal(rejected.status, 401);
  await purgeExpiredSessions(db, Date.now());
  assert.equal(await db.prepare('SELECT id FROM runs WHERE id=?').bind(run_id).first(), null);
  assert.equal((await other.dashboard()).open_count, 1);
});

test('keeps dashboard GET read-only after a test slot passes its deadline', async (context) => {
  const { db } = await testMonitor(context);
  const visitor = browserRequest(db);
  await visitor.post('/api/demo/session');
  await visitor.post('/api/demo', { mode: 'missing' });
  await db.prepare("UPDATE schedule_slots SET deadline_at=0 WHERE kind='demo'").bind().run();
  assert.equal((await visitor.dashboard()).open_count, 0);
  await visitor.post('/api/demo/pulse');
  assert.equal((await visitor.dashboard()).open_count, 1);
});

test('permits only signed scheduler claims for this workflow, origin and event', async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const repository = 'owner/batchwatch';
  const audience = 'https://batchwatch.example';
  const signing = (claims = {}) => new SignJWT({
    repository, ref: 'refs/heads/main', workflow_ref: repository + '/.github/workflows/scheduled-monitor.yml@refs/heads/main',
    event_name: 'schedule', ...claims,
  }).setProtectedHeader({ alg: 'RS256' }).setIssuer('https://token.actions.githubusercontent.com')
    .setAudience(audience).setIssuedAt().setNotBefore('0 seconds ago').setExpirationTime('5 minutes').sign(privateKey);
  const config = { audience, repository, keys: publicKey };
  await verifyScheduler('Bearer ' + await signing(), config);
  const unauthorizedEvent = await signing({ event_name: 'pull_request' });
  const unauthorizedWorkflow = await signing({ workflow_ref: repository + '/.github/workflows/ci.yml@refs/heads/main' });
  const valid = await signing();
  for (const token of [unauthorizedEvent, unauthorizedWorkflow, valid.slice(0, -8) + 'invalid1']) {
    await assert.rejects(verifyScheduler('Bearer ' + token, config), (error) => error.status === 403);
  }
  await assert.rejects(verifyScheduler('Bearer ' + valid, { ...config, audience: 'https://elsewhere.example' }), (error) => error.status === 403);
});
test('links actual staging attempts to one incident and emits just one open and recovery alert', async (context) => {
  const { db, time } = await testMonitor(context);
  const identity = (runId) => ({ runId, attempt: 1, trigger: 'workflow_dispatch' });
  const at = time();
  const complete = { phase: 'complete', raw_count: 6, unique_count: 6 };
  await assert.rejects(recordStaging(db, identity('11'), complete, at), (error) => error.status === 409);
  await recordStaging(db, identity('10'), { phase: 'start', scenario: 'healthy' }, at);
  await recordStaging(db, identity('10'), complete, at + 5);
  await recordStaging(db, identity('11'), { phase: 'start', scenario: 'layout' }, at + 10);
  const low = { phase: 'complete', raw_count: 0, unique_count: 0 };
  await recordStaging(db, identity('11'), low, at + 15);
  await recordStaging(db, identity('11'), low, at + 20);
  await recordStaging(db, identity('12'), { phase: 'start', scenario: 'duplicate' }, at + 30);
  await recordStaging(db, identity('12'), { phase: 'complete', raw_count: 7, unique_count: 6 }, at + 40);
  const blocked = await stagingStatus(db);
  assert.equal(blocked.snapshot.id, '10-1');
  assert.equal(blocked.incidents.length, 1);
  assert.equal(blocked.incidents[0].latest_run_id, '12-1');
  assert.deepEqual(recentAlerts([], blocked.incidents).map((alert) => alert.state), ['opened']);
  assert.match(blocked.runs[0].source_url, /contest-project\/actions\/runs\/12\/attempts\/1$/);

  await recordStaging(db, identity('13'), { phase: 'start', scenario: 'healthy' }, at + 50);
  const resolution = await recordStaging(db, identity('13'), complete, at + 55);
  assert.equal(resolution.duplicate_count, 0);
  const recovered = await stagingStatus(db);
  assert.equal(recovered.snapshot.id, '13-1');
  assert.deepEqual(recentAlerts([], recovered.incidents).map((alert) => alert.state), ['resolved', 'opened']);
  const timeline = await stagingTimeline(db, recovered.incidents[0].id);
  assert.deepEqual(timeline.attempts.map((run) => run.run_id), ['13', '12', '11']);
  assert.equal(timeline.opened_at, at + 15);
  assert.equal(timeline.resolved_at, at + 55);
});

test('records scheduled staging completion timeout with the expected slot and rejects a conflicting replay', async (context) => {
  const { db, time } = await testMonitor(context);
  const identity = { runId: '21', attempt: 2, trigger: 'schedule' };
  const at = time();
  const run = await recordStaging(db, identity, { phase: 'start', scenario: 'healthy' }, at);
  assert.equal(new Date(run.expected_at).getUTCMinutes(), 12);
  await closeInterruptedStaging(db, at + 5 * 60_000);
  const staging = await stagingStatus(db);
  assert.equal(staging.runs[0].failure_kind, 'timeout');
  assert.equal(staging.incidents[0].opened_at, at + 5 * 60_000);
  await assert.rejects(
    recordStaging(db, identity, { phase: 'complete', raw_count: 6, unique_count: 6 }, at + 5 * 60_000 + 1),
    (error) => error.status === 409,
  );
});

test('serves a private demo timeline and emits stable event IDs across repeat failures', async (context) => {
  const { db } = await testMonitor(context);
  const a = browserRequest(db);
  const b = browserRequest(db);
  await a.post('/api/demo/session');
  await b.post('/api/demo/session');
  await a.post('/api/demo', { mode: 'layout' });
  const first = await a.dashboard();
  const incident = first.incidents[0].id;
  const timelinePath = '/api/incidents/' + incident + '/timeline';
  assert.equal((await b.request(timelinePath)).status, 404);
  await a.post('/api/incidents/' + incident + '/retry');
  const repeated = await a.dashboard();
  assert.deepEqual(repeated.alerts, first.alerts);
  await a.post('/api/input/restore');
  await a.post('/api/incidents/' + incident + '/retry');
  const done = await a.dashboard();
  assert.deepEqual(done.alerts.map((alert) => alert.state), ['resolved', 'opened']);
  const history = await (await a.request(timelinePath)).json();
  assert.equal(history.expected_at, null);
  assert.ok(history.resolved_at >= history.opened_at);
  assert.deepEqual(history.attempts.map((run) => run.status), ['succeeded', 'failed', 'failed']);
});
test('isolates backup cases from Contestly and validates schema even when SQLite integrity passes', async (context) => {
  const { db, time } = await testMonitor(context);
  const at = time();
  const identity = (runId, job) => ({ runId, job, trigger: 'workflow_dispatch', attempt: 1 });
  const badBackup = { phase: 'complete', expected_rows: 3, restored_rows: 3, integrity_ok: true,
    required_tables_ok: false, checksum_match: false };
  await recordStaging(db, identity('31', 'contestly'), { phase: 'start', scenario: 'layout' }, at);
  await recordStaging(db, identity('31', 'contestly'), { phase: 'complete', raw_count: 0, unique_count: 0 }, at + 1);
  await recordStaging(db, identity('32', 'backup'), { phase: 'start', scenario: 'error' }, at + 2);
  const opened = await recordStaging(db, identity('32', 'backup'), badBackup, at + 3);
  assert.equal(opened.failure_kind, 'backup_schema');
  assert.equal(opened.evidence.restored_rows, 3);
  assert.match(opened.source_url, /doddak-147\/batchwatch\/actions\/runs\/32/);
  const two = await stagingStatus(db);
  assert.equal(two.incidents.filter((item) => item.resolved_at == null).length, 2);

  await recordStaging(db, identity('33', 'backup'), { phase: 'start', scenario: 'healthy' }, at + 4);
  await recordStaging(db, identity('33', 'backup'), { ...badBackup, required_tables_ok: true, checksum_match: true }, at + 5);
  const recovered = await stagingStatus(db);
  assert.equal(recovered.snapshots.backup.id, 'backup-33-1');
  assert.equal(recovered.incidents.find((item) => item.job === 'contestly').resolved_at, null);
  const timeline = await stagingTimeline(db, recovered.incidents.find((item) => item.job === 'backup').id);
  assert.deepEqual(timeline.attempts.map((item) => item.evidence.required_tables_ok), [true, false]);
  assert.equal(recentAlerts([], recovered.incidents).filter((item) => item.job === 'backup').length, 2);
});

test('reports a due timer as missed even after a manual tick, and counts a real scheduler execution', async (context) => {
  const { db, time, advance, monitor } = await testMonitor(context);
  const { default: worker, runOperationsTick } = await import('../dist/server/index.js');
  await runOperationsTick(db, 'github-actions', time, { trigger: 'workflow_dispatch', runId: '300' });
  const start = (await monitor.dashboard()).settings.next_due_at;
  await db.prepare("INSERT INTO schedule_slots (id, scheduled_at, deadline_at, kind) VALUES ('legacy-slot', ?, ?, 'timer')")
    .bind(start - scheduleIntervalMs, start - scheduleIntervalMs + scheduleGraceMs).run();
  await db.prepare(
    "INSERT INTO runs (id, slot_id, trigger, input_mode, status, started_at, finished_at) " +
    "VALUES ('legacy-run','legacy-slot','scheduled','healthy','succeeded',?,?)",
  ).bind(start - scheduleIntervalMs, start - scheduleIntervalMs + 1).run();
  advance(start - time() + scheduleGraceMs);
  await runOperationsTick(db, 'github-actions', time, { trigger: 'workflow_run', runId: '301' });
  let report = await readSevenDayReport(db, time());
  assert.equal(report.jobs[0].missed, 1);
  assert.equal(report.jobs[0].on_time, 0);
  assert.equal(report.jobs[0].latest_success_at, null);
  advance(start + scheduleIntervalMs - time());
  await runOperationsTick(db, 'github-actions', time, { trigger: 'schedule', runId: '302' });
  const staged = { runId: '303', trigger: 'workflow_dispatch', attempt: 1 };
  await recordStaging(db, staged, { phase: 'start', scenario: 'healthy' }, time());
  await recordStaging(db, staged, { phase: 'complete', raw_count: 6, unique_count: 6 }, time());
  report = await readSevenDayReport(db, time());
  assert.equal(report.jobs[0].on_time, 1);
  assert.equal(report.jobs[0].evaluated, 2);
  assert.equal(report.jobs[1].evaluated, 0);
  assert.equal(report.jobs[1].latest_success_at, null);
  const response = await worker.fetch(new Request('https://batchwatch.example/api/operations'), { DB: db });
  const operations = await response.json();
  assert.deepEqual(Object.fromEntries(Object.entries(operations.checks).map(([key, check]) => [key, check.run_id])),
    { workflow_dispatch: '300', workflow_run: '301', schedule: '302' });
});

test('keeps recent scheduled report statuses and the recovery median separate', () => {
  const report = summarizeSchedule({
    policy: { interval: 100, offset: 0, grace: 40 },
    enabledAt: 100,
    since: 100, until: 602,
    executions: [
      { expected_at: 100, status: 'succeeded', finished_at: 130 },
      { expected_at: 200, status: 'succeeded', finished_at: 250 },
      { expected_at: 300, status: 'failed', finished_at: 320 },
      { expected_at: 500, status: 'running', finished_at: null },
    ],
    recoveries: [{ opened_at: 10, resolved_at: 15 }, { opened_at: 20, resolved_at: 35 }],
  });
  assert.deepEqual([report.on_time, report.late, report.failed, report.missed, report.pending], [1, 1, 2, 1, 1]);
  assert.equal(report.evaluated, 5);
  assert.equal(report.median_recovery_ms, 10);
  assert.equal(report.latest_success_at, 250);
});

test('attributes a real collection drop to one comparable source and recovers the same incident', async (context) => {
  const { db, time } = await testMonitor(context);
  const day = Math.floor(time() / dayMs) * dayMs;
  const job = 'contestly-production';
  const source = (fetched_count, max_pages) => ({ status: 'success', fetched_count, count: 150, pages: 5, max_pages });
  const metrics = (wevity, maxPages = 5) => ({
    phase: 'complete', outcome: 'success', raw_count: 450, unique_count: 350,
    sources: {
      thinkcontest: source(100, null), wevity: source(wevity, maxPages), contestkorea: source(80, 5),
    },
  });
  async function collect(runId, index, complete, mode = 'publish', trigger = 'schedule') {
    const identity = { runId: String(runId), attempt: 1, trigger, job };
    const at = day + dayMs * index + 100;
    await recordStaging(db, identity, { phase: 'start', mode }, at);
    const review = await recordStaging(db, identity, { ...complete, phase: 'review' }, at + 50);
    if (runId === 505) assert.deepEqual(review.blocked_sources, ['wevity']);
    return recordStaging(db, identity, complete, at + 100);
  }
  for (const [index, n] of [90, 100, 110].entries()) await collect(index + 500, index, metrics(n));
  const verify = await collect(503, 2.5, metrics(12), 'verify', 'workflow_dispatch');
  assert.equal(verify.failure_kind, 'yield_drop');
  assert.equal((await stagingStatus(db)).incidents.length, 0);
  const alternate = await collect(504, 2.75, metrics(17, 2));
  assert.equal(alternate.evidence.sources.wevity.sample_count, 0);

  const failed = await collect(505, 3, metrics(8));
  assert.equal(failed.failure_kind, 'yield_drop');
  assert.equal(failed.evidence.reviewed, true);
  assert.deepEqual(failed.evidence.blocked_sources, ['wevity']);
  assert.deepEqual(failed.evidence.sources.wevity, {
    ...source(8, 5), sample_count: 3, baseline_count: 100, below_count: 50, anomaly: true,
  });
  assert.equal(failed.evidence.sources.thinkcontest.anomaly, false);
  const incident = (await stagingStatus(db)).incidents[0];
  assert.equal(incident.job, job);
  assert.equal(incident.source_key, 'wevity');
  const recovered = await collect(506, 4, metrics(105));
  assert.equal(recovered.status, 'succeeded');
  assert.equal(recovered.evidence.sources.wevity.sample_count, 3);
  const state = await stagingStatus(db);
  assert.equal(state.incidents[0].id, incident.id);
  assert.equal(state.incidents[0].resolved_at, recovered.finished_at);
  assert.equal(state.snapshots[job].id, recovered.id);
  assert.match(recovered.source_url, /contest-project\/actions\/runs\/506/);

  const original = { runId: '505', attempt: 1, trigger: 'schedule', job };
  assert.deepEqual(await recordStaging(db, original, metrics(8), day + dayMs * 5), failed);
  await assert.rejects(recordStaging(db, original, metrics(6), day + dayMs * 5), (error) => error.status === 409);

  const until = day + dayMs * 4 + 60 * 60_000;
  const report = await readSevenDayReport(db, until);
  const published = report.jobs.find((row) => row.key === job);
  const slots = await readReportDetails(db, job, { until, category: 'slots', page: 1 });
  const recoveries = await readReportDetails(db, job, { until, category: 'recoveries', page: 1 });
  assert.equal(published.evaluated, slots.total);
  assert.equal(published.failed, slots.rows.filter((row) => row.status === 'failed').length);
  assert.equal(published.recovery_count, recoveries.total);
  assert.equal(recoveries.rows[0].id, incident.id);
  assert.equal(slots.rows[0].attempts[0].source_url, recovered.source_url);
  assert.equal(slots.rows.flatMap((row) => row.attempts).some((run) => run.source_url.includes('/runs/503/')), false);
});

test('returns evidence for a cached source without treating cached counts as new data', async (context) => {
  const { db, time } = await testMonitor(context);
  const identity = { runId: '600', attempt: 1, trigger: 'schedule', job: 'contestly-production' };
  const cached = { status: 'cached', fetched_count: null, count: 120, pages: null, max_pages: 5 };
  const other = { ...cached, status: 'success', fetched_count: 40, pages: 3 };
  await recordStaging(db, identity, { phase: 'start', mode: 'publish' }, time());
  const result = await recordStaging(db, identity, {
    phase: 'complete', outcome: 'success', raw_count: 360, unique_count: 290,
    sources: { thinkcontest: { ...other, max_pages: null }, wevity: cached, contestkorea: other },
  }, time() + 100);
  assert.equal(result.failure_kind, 'source_unavailable');
  assert.equal(result.evidence.sources.wevity.fetched_count, null);
  assert.equal(result.evidence.sources.wevity.count, 120);
});

test('keeps independent source timelines when two sources fail and only one recovers', async (context) => {
  const { db, time } = await testMonitor(context);
  const job = 'contestly-production';
  const cached = { status: 'cached', fetched_count: null, count: 80, pages: null, max_pages: 5 };
  const healthy = { ...cached, status: 'success', fetched_count: 40, pages: 3 };
  const sources = { thinkcontest: { ...cached, max_pages: null }, wevity: cached, contestkorea: healthy };

  async function publish(runId, at, nowSources, expectedBlocked) {
    const identity = { runId, attempt: 1, trigger: 'schedule', job };
    const metrics = { outcome: 'success', raw_count: 240, unique_count: 210, sources: nowSources };
    await recordStaging(db, identity, { phase: 'start', mode: 'publish' }, at);
    const reviewed = await recordStaging(db, identity, { phase: 'review', ...metrics }, at + 1);
    assert.deepEqual(reviewed.blocked_sources, expectedBlocked);
    assert.deepEqual(await recordStaging(db, identity, { phase: 'review', ...metrics }, at + 2), reviewed);
    await assert.rejects(recordStaging(db, identity, { phase: 'complete', ...metrics, unique_count: 209 }, at + 3),
      (error) => error.status === 409);
    await recordStaging(db, identity, { phase: 'complete', ...metrics }, at + 4);
  }

  await publish('701', time(), sources, ['thinkcontest', 'wevity']);
  await publish('702', time() + dayMs, { ...sources, wevity: healthy }, ['thinkcontest']);
  const { incidents } = await stagingStatus(db);
  const wevity = incidents.find((item) => item.source_key === 'wevity');
  const thinkcontest = incidents.find((item) => item.source_key === 'thinkcontest');
  assert.equal(incidents.length, 2);
  assert.notEqual(wevity.resolved_at, null);
  assert.equal(thinkcontest.resolved_at, null);
  const wevityHistory = await stagingTimeline(db, wevity.id);
  const thinkcontestHistory = await stagingTimeline(db, thinkcontest.id);
  assert.deepEqual(wevityHistory.attempts.map((run) => run.status), ['succeeded', 'failed']);
  assert.deepEqual(thinkcontestHistory.attempts.map((run) => run.status), ['failed', 'failed']);
  assert.deepEqual(recentAlerts([], incidents).map((item) => item.source_key).sort(), ['thinkcontest', 'wevity', 'wevity']);
});

test('authenticates the independent timer without letting it masquerade as GitHub Actions', async (context) => {
  const { db } = await testMonitor(context);
  const token = 'a'.repeat(64);
  const hash = createHash('sha256').update(token).digest('hex');
  const route = 'https://batchwatch.example/api/monitor/timer';
  const env = { DB: db, BATCHWATCH_TIMER_TOKEN_SHA256: hash };
  const call = (value) => httpWorker.fetch(new Request(route, {
    method: 'POST', headers: value ? { Authorization: 'Bearer ' + value } : {},
  }), env);
  assert.equal((await call()).status, 401);
  assert.equal((await call('b'.repeat(64))).status, 403);
  assert.equal(await db.prepare('SELECT * FROM monitor_timer_heartbeat').first(), null);
  const result = await call(token);
  assert.equal(result.status, 200);
  const data = await result.json();
  assert.equal(data.heartbeat.source, 'timer');
  assert.equal(data.heartbeat.status, 'healthy');
  assert.ok(data.checks.timer.checked_at);
  assert.equal(data.checks.schedule, undefined);
});

test('opens a public report recovery timeline for older decimal slot IDs only within operations', async (context) => {
  const { db, time } = await testMonitor(context);
  const slot = 'timer-' + time() + '.0';
  const id = 'miss-' + slot;
  await db.prepare("INSERT INTO schedule_slots (id, scheduled_at, deadline_at, kind) VALUES (?, ?, ?, 'timer')")
    .bind(slot, time(), time() + 100).run();
  await db.prepare(
    "INSERT INTO incidents (id,slot_id,kind,state,opened_at,detected_after_ms,resolved_at) VALUES (?,?,'missing','resolved',?,0,?)",
  ).bind(id, slot, time() + 100, time() + 200).run();
  const visitor = browserRequest(db);
  const result = await visitor.request('/api/operations/incidents/' + id + '/timeline');
  assert.equal(result.status, 200);
  assert.equal((await result.json()).kind, 'missing');
  await visitor.post('/api/demo/session');
  await visitor.post('/api/demo', { mode: 'layout' });
  const demo = (await visitor.dashboard()).incidents[0].id;
  assert.equal((await visitor.request('/api/operations/incidents/' + demo + '/timeline')).status, 404);
});

test('isolates Ubuntu service credentials and queues each source transition once', async (context) => {
  const { db } = await testMonitor(context);
  const monitorToken = 'a'.repeat(64);
  const collectionToken = 'b'.repeat(64);
  const hash = (value) => createHash('sha256').update(value).digest('hex');
  const env = { DB: db, BATCHWATCH_SYSTEMD_TOKEN_SHA256: hash(monitorToken), BATCHWATCH_COLLECTION_TOKEN_SHA256: hash(collectionToken) };
  const request = (path, token, body) => httpWorker.fetch(new Request('https://batchwatch.example' + path, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  }), env);
  const timers = '/api/monitor/systemd';
  const tick = { collection_enabled: true };
  assert.equal((await request(timers, collectionToken, tick)).status, 403);
  const signal = await request(timers, monitorToken, tick);
  assert.equal((await signal.json()).heartbeat.source, 'systemd');

  const route = '/api/staging/contestly-server/events';
  const notify = '/api/operations/notifications';
  const first = '00000000-0000-4000-8000-000000000001';
  const next = '00000000-0000-4000-8000-000000000002';
  const cached = { status: 'cached', fetched_count: null, count: 90, pages: null, max_pages: 5 };
  const healthy = { ...cached, status: 'success', fetched_count: 45, pages: 3 };
  async function send(runId, wevity) {
    const base = { run_id: runId, scheduled: true };
    const sources = { thinkcontest: { ...healthy, max_pages: null }, wevity, contestkorea: healthy };
    const metrics = { ...base, outcome: 'success', raw_count: 270, unique_count: 230, sources };
    assert.equal((await request(route, collectionToken, {
      ...base, phase: 'start', mode: 'publish', collector_mode: 'observe',
    })).status, 200);
    assert.equal((await request(route, collectionToken, { ...metrics, phase: 'review' })).status, 200);
    const result = { ...metrics, phase: 'complete' };
    assert.equal((await request(route, collectionToken, result)).status, 200);
    assert.equal((await request(route, collectionToken, result)).status, 200);
  }
  assert.equal((await request(route, monitorToken, { phase: 'error' })).status, 403);
  await send(first, cached);
  await send(next, healthy);
  assert.equal((await request(notify, collectionToken)).status, 403);
  const events = await (await request(notify, monitorToken)).json();
  assert.deepEqual(events.map(({ source, state }) => [source, state]), [['위비티', 'opened'], ['위비티', 'resolved']]);
  assert.equal(events[0].collected, null);
  assert.match(events[1].log_url, /collection-runs\/00000000-0000-4000-8000-000000000002$/);
  assert.equal((await (await request('/api/operations/collection-runs/' + next, monitorToken)).json()).collector_mode, 'observe');
  for (const event of events) {
    assert.equal((await request(notify + '/ack', monitorToken, { id: event.id })).status, 200);
    assert.equal((await request(notify + '/ack', monitorToken, { id: event.id })).status, 200);
  }
  assert.deepEqual(await (await request(notify, monitorToken)).json(), []);
});

test('shows a sanitized public collection snapshot without importing it as execution evidence', () => {
  const stamp = '2026-12-04T09:01:41+09:00';
  const snapshot = normalizePublicCollection({
    updated_at: stamp,
    sources: {
      wevity: { status: 'success', count: 204, last_success_at: stamp, debug: 'private detail' },
      extra: { status: 'success', count: 5 },
    },
  });
  assert.deepEqual(snapshot, { updated_at: Date.parse(stamp), sources: {
    wevity: { status: 'success', count: 204, last_success_at: Date.parse(stamp) },
  } });
});

test('keeps a newer observed public snapshot when a stale response arrives', async (context) => {
  const { db, time } = await testMonitor(context);
  const snapshot = (updated, count) => ({
    updated_at: new Date(updated).toISOString(), sources: { wevity: { count, status: 'success' } },
  });
  await storePublicCollection(db, snapshot(time(), 204), time());
  await storePublicCollection(db, snapshot(time() - 1, 25), time() + 1);
  const stored = await db.prepare('SELECT data_json FROM public_collection_cache WHERE id=1').first();
  assert.equal(JSON.parse(stored.data_json).sources.wevity.count, 204);
  assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM staging_runs").first()).count, 0);
});

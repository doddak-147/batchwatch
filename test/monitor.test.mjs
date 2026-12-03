import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, test } from 'node:test';
import { openLocalDatabase } from '../src/local-db.mjs';
import { createMonitor, demoGraceMs, runTimeoutMs, scheduleGraceMs, scheduleIntervalMs } from '../src/monitor.mjs';

const read = (name) => readFile(new URL('../' + name, import.meta.url), 'utf8');
const schema = await read('drizzle/0000_batchwatch.sql');
const sources = { healthy: await read('fixtures/contestly.html'), layout: await read('fixtures/contestly-layout.html') };
let httpWorker;

before(async () => {
  await import('../scripts/build.mjs');
  httpWorker = (await import('../dist/server/index.js')).default;
});

function testMonitor(context) {
  let at = 1_800_000_000_000;
  const db = openLocalDatabase(':memory:', schema);
  context.after(() => db.close());
  return { db, monitor: createMonitor(db, sources, () => at), advance: (ms) => { at += ms; }, time: () => at };
}

test('preserves the last verified data when the listing structure changes', async (context) => {
  const { monitor } = testMonitor(context);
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
  const { monitor, advance } = testMonitor(context);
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
  const { monitor } = testMonitor(context);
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
  const { monitor, advance, time } = testMonitor(context);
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
  const { monitor, advance } = testMonitor(context);
  const initial = await monitor.dashboard();
  advance(scheduleIntervalMs);
  await Promise.all([monitor.maintain(), monitor.maintain()]);
  const ran = await monitor.dashboard();
  assert.equal(ran.runs.filter((run) => run.trigger === 'scheduled').length, 1);
  assert.equal(ran.settings.next_due_at, initial.settings.next_due_at + scheduleIntervalMs);
  advance(scheduleIntervalMs + scheduleGraceMs + 16);
  const delayed = await monitor.dashboard();
  assert.equal(delayed.incidents[0].kind, 'missing');
  assert.equal(delayed.incidents[0].detected_after_ms, 16);
});

test('allows only one concurrent retry that resolves the same incident', async (context) => {
  const { monitor } = testMonitor(context);
  await monitor.runScenario('error');
  const [incident] = (await monitor.dashboard()).incidents;
  await monitor.restoreInput();
  const results = await Promise.allSettled([monitor.retryIncident(incident.id), monitor.retryIncident(incident.id)]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.find((result) => result.status === 'rejected').reason.status, 409);
  assert.equal((await monitor.dashboard()).runs.filter((run) => run.incident_id === incident.id).length, 1);
});

test('reports an unfinished run when its execution timeout is reached', async (context) => {
  const { monitor, db, time, advance } = testMonitor(context);
  await monitor.dashboard();
  await db.prepare(
    "INSERT INTO runs (id,trigger,input_mode,status,started_at) VALUES ('unfinished','manual','healthy','running',?)",
  ).bind(time()).run();
  advance(runTimeoutMs);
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

test('serves the built dashboard and rejects invalid or cross-origin requests', async (context) => {
  const { db } = testMonitor(context);
  const request = (path, options) => httpWorker.fetch(new Request('https://batchwatch.example' + path, options), { DB: db });
  const post = (mode, origin = 'https://batchwatch.example') => ({
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ mode }),
  });
  assert.match(await (await request('/')).text(), /작업 운영 현황/);
  assert.match(await (await request('/app.js')).text(), /scenario-form/);
  assert.equal((await request('/api/health')).status, 200);
  assert.equal((await request('/api/demo', post('healthy', 'https://other.example'))).status, 403);
  assert.equal((await request('/api/demo', post('invalid'))).status, 400);
  const run = await request('/api/demo', post('layout'));
  assert.equal(run.status, 201);
  const { run_id } = await run.json();
  assert.equal((await (await request('/api/runs/' + run_id)).json()).raw_count, 0);
  assert.equal((await request('/api/runs/unknown')).status, 404);
  assert.equal((await (await request('/api/dashboard')).json()).open_count, 1);
});

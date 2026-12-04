import html from '../public/index.html';
import css from '../public/styles.css';
import js from '../public/app.js';
import healthy from '../fixtures/contestly.html';
import layout from '../fixtures/contestly-layout.html';
import { createMonitor, operationsScope, UserError } from './monitor.mjs';
import { activeSession, cookieScope, issueSession, purgeExpiredSessions, sessionCookie } from './sessions.mjs';
import { defaultRepository, verifyScheduler, verifyServiceToken } from './scheduler-auth.mjs';
import { closeInterruptedStaging, recordStaging, serverRunDetails, stagingStatus } from './staging.mjs';
import { stagingEventJobs, stagingJobs } from './job-policies.mjs';
import { readReportDetails, readSevenDayReport } from './operating-report.mjs';
import { incidentTimeline, recentAlerts, stagingTimeline } from './incident-feed.mjs';
import { siteScheduler } from './site-scheduler.mjs';
import { acknowledgeNotification, pendingNotifications } from './operation-notifications.mjs';
import { publicCollection, storePublicCollection } from './contestly-public.mjs';

const assetMap = new Map([
  ['/', [html, 'text/html; charset=utf-8']],
  ['/styles.css', [css, 'text/css; charset=utf-8']],
  ['/app.js', [js, 'text/javascript; charset=utf-8']],
]);
export const heartbeatTimeoutMs = 30 * 60_000;
const fallbackHeartbeatTimeoutMs = 75 * 60_000;
const timerHeartbeatTimeoutMs = 12 * 60_000;
const noStore = {
  'Content-Security-Policy': "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'Cache-Control': 'no-store',
};

function json(body, status = 200, headers = {}) {
  return Response.json(body, { status, headers: { ...noStore, ...headers } });
}

export function monitorFor(database, now, scope) {
  return createMonitor(database, { healthy, layout }, now, scope);
}

export function evaluateHeartbeat(checkedAt, at = Date.now(), enabledAt = null, threshold = heartbeatTimeoutMs) {
  const age = checkedAt == null ? null : Math.max(0, at - checkedAt);
  const late = checkedAt == null && enabledAt != null && at - enabledAt >= threshold;
  return {
    status: age == null ? (late ? 'stale' : 'waiting') : age >= threshold ? 'stale' : 'healthy',
    checked_at: checkedAt,
    age_ms: age,
    threshold_ms: threshold,
  };
}

function schedulerHealth(heartbeat, primary, fallback, timer, systemd, enabledAt, at = Date.now()) {
  if (heartbeat?.source === 'local') {
    return { ...evaluateHeartbeat(heartbeat.checked_at, at, enabledAt), source: 'local' };
  }
  const alwaysOn = evaluateHeartbeat(systemd?.checked_at ?? null, at, enabledAt, timerHeartbeatTimeoutMs);
  if (alwaysOn.status === 'healthy') return { ...alwaysOn, source: 'systemd' };
  const external = evaluateHeartbeat(timer?.checked_at ?? null, at, enabledAt, timerHeartbeatTimeoutMs);
  if (external.status === 'healthy') return { ...external, source: 'timer' };
  const github = evaluateHeartbeat(primary?.checked_at ?? null, at, enabledAt);
  const backup = evaluateHeartbeat(fallback?.checked_at ?? null, at, enabledAt, fallbackHeartbeatTimeoutMs);
  if (github.status !== 'healthy' && fallback && (backup.status === 'healthy' || primary == null)) {
    return { ...backup, source: 'fallback' };
  }
  return primary || !timer ? { ...github, source: primary ? 'github-actions' : null } : { ...external, source: 'timer' };
}

export async function operationStatus(db) {
  const [settings, heartbeat, missed, successful, latest, checks, baseline, fallback, timer, systemd] = await Promise.all([
    db.prepare('SELECT next_due_at FROM monitor_settings WHERE scope=?').bind(operationsScope).first(),
    db.prepare('SELECT checked_at, source FROM monitor_heartbeat WHERE id=1').first(),
    db.prepare("SELECT COUNT(*) AS total FROM incidents WHERE scope=? AND kind='missing'").bind(operationsScope).first(),
    db.prepare("SELECT COUNT(*) AS total FROM runs WHERE scope=? AND trigger='scheduled' AND status='succeeded'").bind(operationsScope).first(),
    db.prepare("SELECT MAX(finished_at) AS finished_at FROM runs WHERE scope=? AND trigger='scheduled' AND status='succeeded'").bind(operationsScope).first(),
    db.prepare('SELECT trigger, checked_at, run_id FROM monitor_check_origins').all(),
    db.prepare('SELECT started_at FROM monitor_report_settings WHERE id=1').first(),
    db.prepare('SELECT checked_at FROM monitor_fallback_heartbeat WHERE id=1').first(),
    db.prepare('SELECT checked_at FROM monitor_timer_heartbeat WHERE id=1').first(),
    db.prepare('SELECT checked_at FROM monitor_systemd_heartbeat WHERE id=1').first(),
  ]);
  const origins = Object.fromEntries(checks.results.map(({ trigger, ...check }) => [trigger, check]));
  if (fallback) origins.fallback = fallback;
  if (timer) origins.timer = timer;
  if (systemd) origins.systemd = systemd;
  return {
    next_due_at: settings?.next_due_at ?? null, checked_at: heartbeat?.checked_at ?? null,
    source: heartbeat?.source ?? null, heartbeat: schedulerHealth(heartbeat, origins.schedule, fallback, timer, systemd, baseline?.started_at ?? null),
    missed_slots: missed.total, successful_slots: successful.total,
    latest_success_at: latest.finished_at,
    checks: origins,
  };
}

export async function runOperationsTick(db, source, now = Date.now, origin = null) {
  await monitorFor(db, now).maintain(origin?.trigger ?? 'local');
  await purgeExpiredSessions(db, now());
  await closeInterruptedStaging(db, now());
  const checkedAt = now();
  const updates = [db.prepare('INSERT OR IGNORE INTO monitor_report_settings (id, started_at) VALUES (1, ?)').bind(checkedAt), db.prepare(
    'INSERT INTO monitor_heartbeat (id, checked_at, source) VALUES (1, ?, ?) ' +
    'ON CONFLICT(id) DO UPDATE SET checked_at=excluded.checked_at, source=excluded.source WHERE excluded.checked_at>=checked_at',
  ).bind(checkedAt, source)];
  if (origin?.trigger === 'systemd') {
    updates.push(db.prepare(
      'INSERT INTO monitor_systemd_heartbeat (id, checked_at, collection_enabled_at) VALUES (1, ?, ?) ' +
      'ON CONFLICT(id) DO UPDATE SET checked_at=MAX(checked_at,excluded.checked_at), ' +
      'collection_enabled_at=COALESCE(collection_enabled_at,excluded.collection_enabled_at)',
    ).bind(checkedAt, origin.collectionEnabled ? checkedAt : null));
  } else if (['fallback', 'timer'].includes(origin?.trigger)) {
    const table = origin.trigger === 'timer' ? 'monitor_timer_heartbeat' : 'monitor_fallback_heartbeat';
    updates.push(db.prepare(
      'INSERT INTO ' + table + ' (id, checked_at) VALUES (1, ?) ' +
      'ON CONFLICT(id) DO UPDATE SET checked_at=excluded.checked_at WHERE excluded.checked_at>=checked_at',
    ).bind(checkedAt));
  } else if (origin) {
    updates.push(db.prepare(
      'INSERT INTO monitor_check_origins (trigger, checked_at, run_id) VALUES (?, ?, ?) ' +
      'ON CONFLICT(trigger) DO UPDATE SET checked_at=excluded.checked_at, run_id=excluded.run_id WHERE excluded.checked_at>=checked_at',
    ).bind(origin.trigger, checkedAt, origin.runId));
  }
  await db.batch(updates);
  return operationStatus(db);
}

function verifyWrite(request, url) {
  const origin = request.headers.get('Origin');
  if (request.headers.get('Sec-Fetch-Site') === 'cross-site' || (origin && origin !== url.origin)) {
    throw new UserError(403, '같은 대시보드에서 요청해 주세요.');
  }
  if (!/^application\/json(?:;|$)/i.test(request.headers.get('Content-Type') ?? '')) {
    throw new UserError(415, 'JSON 요청만 처리할 수 있습니다.');
  }
}

async function jsonInput(request) {
  let size = 0;
  let text = '';
  const decoder = new TextDecoder();
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > 2048) throw new UserError(413, '요청 본문이 너무 큽니다.');
    text += decoder.decode(chunk, { stream: true });
  }
  try {
    return JSON.parse(text + decoder.decode());
  } catch {
    throw new UserError(400, 'JSON 입력을 확인해 주세요.');
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const asset = assetMap.get(url.pathname);
    if (asset && ['GET', 'HEAD'].includes(request.method)) {
      const [content, mime] = asset;
      return new Response(request.method === 'HEAD' ? null : content, {
        headers: { ...noStore, 'Content-Type': mime },
      });
    }
    if (url.pathname === '/favicon.ico') return new Response(null, { status: 204 });

    try {
      const db = env.DB;
      const { pathname } = url;
      if (request.method === 'POST' && pathname === '/mcp') {
        const caller = {
          id: request.headers.get('oai-authenticated-user-id'),
          email: request.headers.get('oai-authenticated-user-email'),
        };
        return json(await siteScheduler(
          await jsonInput(request), caller, env.BATCHWATCH_SCHEDULER_OWNER_EMAIL,
          () => operationStatus(db), () => runOperationsTick(db, 'fallback', Date.now, { trigger: 'fallback' }),
        ));
      }
      if (request.method === 'GET' && pathname === '/api/health') {
        if (!db) return json({ status: 'unavailable' }, 503);
        await db.prepare('SELECT scope FROM monitor_settings LIMIT 1').first();
        return json({ status: 'ok' });
      }
      if (request.method === 'GET' && pathname === '/api/monitor/health') {
        if (!db) return json(evaluateHeartbeat(null), 503);
        const [heartbeat, scheduled, baseline, fallback, timer, systemd] = await Promise.all([
          db.prepare('SELECT checked_at, source FROM monitor_heartbeat WHERE id=1').first(),
          db.prepare("SELECT checked_at FROM monitor_check_origins WHERE trigger='schedule'").first(),
          db.prepare('SELECT started_at FROM monitor_report_settings WHERE id=1').first(),
          db.prepare('SELECT checked_at FROM monitor_fallback_heartbeat WHERE id=1').first(),
          db.prepare('SELECT checked_at FROM monitor_timer_heartbeat WHERE id=1').first(),
          db.prepare('SELECT checked_at FROM monitor_systemd_heartbeat WHERE id=1').first(),
        ]);
        const status = schedulerHealth(heartbeat, scheduled, fallback, timer, systemd, baseline?.started_at ?? null);
        return json(status, status.status === 'healthy' ? 200 : 503);
      }
      if (request.method === 'GET' && pathname === '/api/operations') {
        return json(await operationStatus(db));
      }
      if (request.method === 'GET' && pathname === '/api/operations/contestly-public') {
        const snapshot = await publicCollection(db);
        return snapshot ? json(snapshot) : json({ error: 'Contestly 공개 수집 상태를 불러올 수 없습니다.' }, 503);
      }
      if (request.method === 'POST' && pathname === '/api/operations/contestly-public') {
        await verifyServiceToken(request.headers.get('Authorization'), env.BATCHWATCH_TIMER_TOKEN_SHA256);
        await storePublicCollection(db, await jsonInput(request));
        return json({ status: 'recorded' });
      }
      if (request.method === 'GET' && pathname === '/api/report') {
        return json(await readSevenDayReport(db));
      }
      if (request.method === 'GET' && pathname === '/api/staging') {
        return json(await stagingStatus(db));
      }
      if (request.method === 'POST' && Object.hasOwn(stagingEventJobs, pathname)) {
        const job = stagingEventJobs[pathname];
        const claims = await verifyScheduler(request.headers.get('Authorization'), {
          audience: url.origin, repository: stagingJobs[job].repository, workflow: stagingJobs[job].workflow,
        });
        const runId = String(claims.run_id ?? '');
        const attempt = Number(claims.run_attempt);
        if (!/^\d{1,21}$/.test(runId) || !Number.isSafeInteger(attempt) || attempt < 1) {
          throw new UserError(403, '워크플로 실행 ID를 확인할 수 없습니다.');
        }
        return json(await recordStaging(db, { runId, attempt, trigger: claims.event_name, job }, await jsonInput(request)));
      }
      if (request.method === 'POST' && pathname === '/api/monitor/tick') {
        const claims = await verifyScheduler(request.headers.get('Authorization'), {
          audience: url.origin, repository: env.BATCHWATCH_REPOSITORY || defaultRepository,
          events: ['schedule', 'workflow_dispatch', 'workflow_run'],
        });
        const runId = String(claims.run_id ?? '');
        if (!/^\d{1,21}$/.test(runId)) throw new UserError(403, '점검 실행 ID가 올바르지 않습니다.');
        return json(await runOperationsTick(db, 'github-actions', Date.now, { trigger: claims.event_name, runId }));
      }
      if (request.method === 'POST' && pathname === '/api/monitor/timer') {
        await verifyServiceToken(request.headers.get('Authorization'), env.BATCHWATCH_TIMER_TOKEN_SHA256);
        return json(await runOperationsTick(db, 'timer', Date.now, { trigger: 'timer' }));
      }
      if (request.method === 'POST' && pathname === '/api/monitor/systemd') {
        await verifyServiceToken(request.headers.get('Authorization'), env.BATCHWATCH_SYSTEMD_TOKEN_SHA256);
        const input = await jsonInput(request);
        if (typeof input?.collection_enabled !== 'boolean') throw new UserError(400, '운영 수집 연동 상태를 확인해 주세요.');
        if (input.public_collection) {
          await storePublicCollection(db, input.public_collection).catch(() => console.warn('Could not update the public catalogue status.'));
        }
        return json(await runOperationsTick(db, 'systemd', Date.now, { trigger: 'systemd', collectionEnabled: input.collection_enabled }));
      }
      if (request.method === 'POST' && pathname === '/api/staging/contestly-server/events') {
        await verifyServiceToken(request.headers.get('Authorization'), env.BATCHWATCH_COLLECTION_TOKEN_SHA256);
        const event = await jsonInput(request);
        if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(event?.run_id ?? '') || typeof event?.scheduled !== 'boolean') {
          throw new UserError(400, '운영 DB 실행 ID와 예약 상태를 확인해 주세요.');
        }
        const trigger = event.scheduled ? 'schedule' : 'workflow_dispatch';
        return json(await recordStaging(db, { runId: event.run_id, attempt: 1, trigger, job: 'contestly-server' }, event));
      }
      if (request.method === 'GET' && pathname === '/api/operations/notifications') {
        await verifyServiceToken(request.headers.get('Authorization'), env.BATCHWATCH_SYSTEMD_TOKEN_SHA256);
        return json(await pendingNotifications(db));
      }
      if (request.method === 'POST' && pathname === '/api/operations/notifications/ack') {
        await verifyServiceToken(request.headers.get('Authorization'), env.BATCHWATCH_SYSTEMD_TOKEN_SHA256);
        const input = await jsonInput(request);
        if (!/^[a-z0-9-]{1,100}:(opened|resolved)$/.test(input?.id ?? '')) throw new UserError(400, '알림 ID를 확인해 주세요.');
        return json(await acknowledgeNotification(db, input.id));
      }

      const current = cookieScope(request);
      if (request.method === 'GET' && pathname === '/api/dashboard') {
        const scope = await activeSession(db, current, Date.now());
        const [demo, operations, staging] = await Promise.all([monitorFor(db, Date.now, scope).dashboard(), operationStatus(db), stagingStatus(db)]);
        return json({ ...demo, operations, staging, alerts: recentAlerts(demo.incidents, staging.incidents) });
      }
      if (request.method === 'GET') {
        const serverRun = pathname.match(/^\/api\/operations\/collection-runs\/([a-f0-9-]{36})$/);
        if (serverRun) return json(await serverRunDetails(db, serverRun[1]));
        const reportJob = pathname.match(/^\/api\/report\/([a-z-]+)$/);
        if (reportJob) {
          const now = Date.now();
          const until = Number(url.searchParams.get('until') ?? now);
          const category = url.searchParams.get('category') ?? 'slots';
          const page = Number(url.searchParams.get('page') ?? 1);
          if (!Number.isSafeInteger(until) || until < now - 3_600_000 || until > now ||
              !['slots', 'recoveries'].includes(category) || !Number.isInteger(page) || page < 1 || page > 100) {
            throw new UserError(400, '집계 기준 시각과 페이지를 확인해 주세요.');
          }
          return json(await readReportDetails(db, reportJob[1], { until, category, page }));
        }
        const operationsCase = pathname.match(/^\/api\/operations\/incidents\/([a-z0-9.-]+)\/timeline$/i);
        if (operationsCase) return json(await incidentTimeline(db, operationsScope, operationsCase[1]));
        const operationsRun = pathname.match(/^\/api\/operations\/runs\/([a-z0-9-]+)$/i);
        if (operationsRun) return json(await monitorFor(db, Date.now, operationsScope).runDetails(operationsRun[1]));
        const stagingCase = pathname.match(/^\/api\/staging\/incidents\/([a-z0-9-]+)\/timeline$/i);
        if (stagingCase) return json(await stagingTimeline(db, stagingCase[1]));
        const incident = pathname.match(/^\/api\/incidents\/([a-z0-9-]+)\/timeline$/i);
        if (incident) {
          const scope = await activeSession(db, current, Date.now());
          return json(await incidentTimeline(db, scope, incident[1]));
        }
        const details = pathname.match(/^\/api\/runs\/([a-z0-9-]+)$/i);
        if (details) {
          const scope = await activeSession(db, current, Date.now());
          return json(await monitorFor(db, Date.now, scope).runDetails(details[1]));
        }
      }
      if (request.method === 'POST' && pathname.startsWith('/api/')) {
        verifyWrite(request, url);
        if (pathname === '/api/demo/session' || pathname === '/api/demo/reset') {
          const scope = await issueSession(db, current, Date.now(), pathname.endsWith('/reset'));
          await monitorFor(db, Date.now, scope).ensureStarted();
          return json({ status: 'ready' }, 201, { 'Set-Cookie': sessionCookie(scope, url.protocol === 'https:') });
        }

        const scope = await activeSession(db, current, Date.now(), true);
        const monitor = monitorFor(db, Date.now, scope);
        if (pathname === '/api/demo/pulse') {
          await monitor.maintain();
          return json({ status: 'checked' });
        }
        if (pathname === '/api/demo') {
          const body = await jsonInput(request);
          if (typeof body?.mode !== 'string') throw new UserError(400, '테스트 입력을 선택해 주세요.');
          return json(await monitor.runScenario(body.mode), 201);
        }
        if (pathname === '/api/input/restore') return json(await monitor.restoreInput());
        const retry = pathname.match(/^\/api\/incidents\/([a-z0-9-]+)\/retry$/i);
        if (retry) return json(await monitor.retryIncident(retry[1]), 201);
      }
      return json({ error: '요청한 페이지를 찾을 수 없습니다.' }, 404);
    } catch (error) {
      if (error instanceof UserError) return json({ error: error.message }, error.status);
      console.error('BatchWatch request failed:', error);
      return json({ error: '작업 상태를 읽거나 기록하지 못했습니다. 잠시 후 다시 시도해 주세요.' }, 500);
    }
  },
};

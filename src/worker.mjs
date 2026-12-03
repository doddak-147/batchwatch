import html from '../public/index.html';
import css from '../public/styles.css';
import js from '../public/app.js';
import healthy from '../fixtures/contestly.html';
import layout from '../fixtures/contestly-layout.html';
import { createMonitor, operationsScope, UserError } from './monitor.mjs';
import { activeSession, cookieScope, issueSession, purgeExpiredSessions, sessionCookie } from './sessions.mjs';
import { defaultRepository, verifyScheduler } from './scheduler-auth.mjs';

const assetMap = new Map([
  ['/', [html, 'text/html; charset=utf-8']],
  ['/styles.css', [css, 'text/css; charset=utf-8']],
  ['/app.js', [js, 'text/javascript; charset=utf-8']],
]);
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

export async function operationStatus(db) {
  const [settings, heartbeat, missed, successful, latest] = await Promise.all([
    db.prepare('SELECT next_due_at FROM monitor_settings WHERE scope=?').bind(operationsScope).first(),
    db.prepare('SELECT checked_at, source FROM monitor_heartbeat WHERE id=1').first(),
    db.prepare("SELECT COUNT(*) AS total FROM incidents WHERE scope=? AND kind='missing'").bind(operationsScope).first(),
    db.prepare("SELECT COUNT(*) AS total FROM runs WHERE scope=? AND trigger='scheduled' AND status='succeeded'").bind(operationsScope).first(),
    db.prepare("SELECT MAX(finished_at) AS finished_at FROM runs WHERE scope=? AND trigger='scheduled' AND status='succeeded'").bind(operationsScope).first(),
  ]);
  return {
    next_due_at: settings?.next_due_at ?? null, checked_at: heartbeat?.checked_at ?? null,
    source: heartbeat?.source ?? null, missed_slots: missed.total, successful_slots: successful.total,
    latest_success_at: latest.finished_at,
  };
}

export async function runOperationsTick(db, source, now = Date.now) {
  await monitorFor(db, now).maintain();
  await purgeExpiredSessions(db, now());
  await db.prepare(
    'INSERT INTO monitor_heartbeat (id, checked_at, source) VALUES (1, ?, ?) ' +
    'ON CONFLICT(id) DO UPDATE SET checked_at=excluded.checked_at, source=excluded.source WHERE excluded.checked_at>=checked_at',
  ).bind(now(), source).run();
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
      if (request.method === 'GET' && pathname === '/api/health') {
        if (!db) return json({ status: 'unavailable' }, 503);
        await db.prepare('SELECT scope FROM monitor_settings LIMIT 1').first();
        return json({ status: 'ok' });
      }
      if (request.method === 'GET' && pathname === '/api/operations') {
        return json(await operationStatus(db));
      }
      if (request.method === 'POST' && pathname === '/api/monitor/tick') {
        await verifyScheduler(request.headers.get('Authorization'), {
          audience: url.origin, repository: env.BATCHWATCH_REPOSITORY || defaultRepository,
        });
        return json(await runOperationsTick(db, 'github-actions'));
      }

      const current = cookieScope(request);
      if (request.method === 'GET' && pathname === '/api/dashboard') {
        const scope = await activeSession(db, current, Date.now());
        const [demo, operations] = await Promise.all([monitorFor(db, Date.now, scope).dashboard(), operationStatus(db)]);
        return json({ ...demo, operations });
      }
      if (request.method === 'GET') {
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

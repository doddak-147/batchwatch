import html from '../public/index.html';
import css from '../public/styles.css';
import js from '../public/app.js';
import healthy from '../fixtures/contestly.html';
import layout from '../fixtures/contestly-layout.html';
import { createMonitor, UserError } from './monitor.mjs';

const assetMap = new Map([
  ['/', [html, 'text/html; charset=utf-8']],
  ['/styles.css', [css, 'text/css; charset=utf-8']],
  ['/app.js', [js, 'text/javascript; charset=utf-8']],
]);
const security = {
  'Content-Security-Policy': "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
};
const noStore = { ...security, 'Cache-Control': 'no-store' };

function json(body, status = 200) {
  return Response.json(body, { status, headers: noStore });
}

export function monitorFor(database, now) {
  return createMonitor(database, { healthy, layout }, now);
}

function verifyWrite(request, url) {
  const origin = request.headers.get('Origin');
  if (request.headers.get('Sec-Fetch-Site') === 'cross-site' || (origin && origin !== url.origin)) {
    throw new UserError(403, '같은 대시보드에서 요청해 주세요.');
  }
  if (!request.headers.get('Content-Type')?.startsWith('application/json')) {
    throw new UserError(415, 'JSON 요청만 처리할 수 있습니다.');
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
      if (request.method === 'GET' && url.pathname === '/api/health') {
        if (!env.DB) return json({ status: 'unavailable' }, 503);
        await env.DB.prepare('SELECT id FROM job_settings LIMIT 1').first();
        return json({ status: 'ok' });
      }
      if (request.method === 'GET' && url.pathname === '/api/dashboard') {
        return json(await monitorFor(env.DB).dashboard());
      }
      if (request.method === 'GET') {
        const details = url.pathname.match(/^\/api\/runs\/([a-z0-9-]+)$/i);
        if (details) return json(await monitorFor(env.DB).runDetails(details[1]));
      }
      if (request.method === 'POST' && url.pathname.startsWith('/api/')) {
        verifyWrite(request, url);
        const monitor = monitorFor(env.DB);
        if (url.pathname === '/api/demo') {
          let body;
          try {
            body = await request.json();
          } catch {
            throw new UserError(400, 'JSON 입력을 확인해 주세요.');
          }
          if (typeof body?.mode !== 'string') throw new UserError(400, '테스트 입력을 선택해 주세요.');
          return json(await monitor.runScenario(body.mode), 201);
        }
        if (url.pathname === '/api/input/restore') {
          return json(await monitor.restoreInput());
        }
        const retry = url.pathname.match(/^\/api\/incidents\/([a-z0-9-]+)\/retry$/i);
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

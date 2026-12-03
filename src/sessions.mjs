import { UserError } from './monitor.mjs';

const cookieName = 'batchwatch_demo';
const sessionLifetimeMs = 2 * 60 * 60_000;
const maxActiveSessions = 500;
const maxActions = 80;
const scopePattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function cookieScope(request) {
  const cookie = request.headers.get('Cookie')?.split(';').map((part) => part.trim())
    .find((part) => part.startsWith(cookieName + '='));
  const scope = cookie?.slice(cookieName.length + 1);
  return scopePattern.test(scope ?? '') ? scope : null;
}

export function sessionCookie(scope, secure) {
  return cookieName + '=' + scope + '; Path=/; Max-Age=' + (sessionLifetimeMs / 1000) +
    '; HttpOnly; SameSite=Lax' + (secure ? '; Secure' : '');
}

export async function activeSession(db, scope, at, mutate = false) {
  if (!scope) throw new UserError(401, '새 시연 세션을 시작해 주세요.');
  const statement = mutate
    ? db.prepare('UPDATE demo_sessions SET actions=actions+1 WHERE scope=? AND expires_at>? AND actions<? RETURNING scope')
      .bind(scope, at, maxActions)
    : db.prepare('SELECT scope FROM demo_sessions WHERE scope=? AND expires_at>?').bind(scope, at);
  if (await statement.first()) return scope;
  const existing = mutate && await db.prepare('SELECT scope FROM demo_sessions WHERE scope=? AND expires_at>?').bind(scope, at).first();
  if (existing) throw new UserError(429, '이 시연 세션의 실행 한도에 도달했습니다. 시연을 초기화해 주세요.');
  throw new UserError(401, '시연 세션이 만료됐습니다. 다시 시작해 주세요.');
}

export async function issueSession(db, current, at, reset = false) {
  if (current && !reset) {
    const active = await db.prepare('SELECT scope FROM demo_sessions WHERE scope=? AND expires_at>?').bind(current, at).first();
    if (active) return active.scope;
  }
  const scope = crypto.randomUUID();
  const [insert] = await db.batch([
    db.prepare(
      'INSERT INTO demo_sessions (scope, expires_at) SELECT ?, ? WHERE ' +
      '(SELECT COUNT(*) FROM demo_sessions WHERE expires_at>?) < ? ' +
      'OR EXISTS (SELECT 1 FROM demo_sessions WHERE scope=? AND expires_at>?)',
    ).bind(scope, at + sessionLifetimeMs, at, maxActiveSessions, current, at),
    db.prepare('UPDATE demo_sessions SET expires_at=0 WHERE scope=? AND EXISTS (SELECT 1 FROM demo_sessions WHERE scope=?)')
      .bind(reset ? current : null, scope),
  ]);
  if (!insert.meta.changes) throw new UserError(429, '시연 접속이 많습니다. 잠시 후 다시 시도해 주세요.');
  return scope;
}

export async function purgeExpiredSessions(db, at) {
  const expired = '(SELECT scope FROM demo_sessions WHERE expires_at<=? ORDER BY expires_at LIMIT 25)';
  return db.batch([
    db.prepare('DELETE FROM contest_records WHERE run_id IN (SELECT id FROM runs WHERE scope IN ' + expired + ')').bind(at),
    db.prepare('UPDATE runs SET incident_id=NULL, parent_run_id=NULL WHERE scope IN ' + expired).bind(at),
    db.prepare('DELETE FROM incidents WHERE scope IN ' + expired).bind(at),
    db.prepare('DELETE FROM runs WHERE scope IN ' + expired).bind(at),
    db.prepare('DELETE FROM schedule_slots WHERE scope IN ' + expired).bind(at),
    db.prepare('DELETE FROM monitor_settings WHERE scope IN ' + expired).bind(at),
    db.prepare('DELETE FROM demo_sessions WHERE scope IN ' + expired).bind(at),
  ]);
}

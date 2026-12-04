import { stagingRunUrl } from './job-policies.mjs';
import { UserError } from './monitor.mjs';

const sources = { thinkcontest: '씽굿', wevity: '위비티', contestkorea: '콘테스트코리아' };
const actions = {
  yield_drop: '원본 목록과 페이지 범위, 파서의 선택자를 확인하세요.',
  source_unavailable: '원본 연결과 수집기 로그를 확인하세요.',
};

export async function pendingNotifications(db) {
  const { results } = await db.prepare(
    'SELECT n.id, n.state, n.occurred_at, i.source_key, i.failure_kind, r.job, r.run_id, r.attempt, r.evidence_json ' +
    'FROM operation_notifications n JOIN staging_incidents i ON i.id=n.incident_id JOIN staging_runs r ON r.id=n.run_id ' +
    "WHERE n.delivered_at IS NULL ORDER BY n.occurred_at, n.state='resolved', n.id LIMIT 6",
  ).all();
  return results.map((row) => {
    const metric = JSON.parse(row.evidence_json ?? '{}').sources?.[row.source_key];
    return {
      id: row.id, state: row.state, at: row.occurred_at, job: row.job,
      source: sources[row.source_key], reason: row.failure_kind,
      collected: metric?.fetched_count ?? null, baseline: metric?.baseline_count ?? null,
      log_url: stagingRunUrl(row.job, row.run_id, row.attempt),
      action: row.state === 'resolved' ? '최신 수집 건수와 배포 결과를 확인하세요.' : actions[row.failure_kind],
    };
  });
}

export async function acknowledgeNotification(db, id, at = Date.now()) {
  const notification = await db.prepare(
    'UPDATE operation_notifications SET delivered_at=COALESCE(delivered_at, ?) WHERE id=? RETURNING id',
  ).bind(at, id).first();
  if (!notification) throw new UserError(404, '등록된 알림을 찾을 수 없습니다.');
  return { status: 'acknowledged', id: notification.id };
}

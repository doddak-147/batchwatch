const $ = (id) => document.getElementById(id);
const modes = {
  healthy: '정상 HTML',
  layout: '목록 구조 변경',
  error: '응답 오류',
  missing: '시작 신호 누락',
  duplicate: '중복 항목 포함',
};
const descriptions = {
  layout: '테스트 HTML의 목록 구조를 바꿔 수집 결과가 0건인 상황을 재현합니다.',
  error: 'HTTP 503 응답을 재현합니다. 자동 재시도가 끝나기 전에 원본을 복원하면 복구 과정을 확인할 수 있습니다.',
  missing: '예정 시각에 시작 신호를 보내지 않습니다. 5초의 유예 시간 뒤 장애를 감지합니다.',
  duplicate: '같은 출처 ID가 두 번 나타나는 목록을 입력해 품질 검사에 걸리는 상황을 재현합니다.',
};
const incidentNames = {
  missing: '시작 신호 미수신',
  low_yield: '수집 건수 기준 미달',
  execution: '원본 응답 오류',
  duplicates: '중복 수집 감지',
  timeout: '실행 시간 초과',
  backup_integrity: 'SQLite 무결성 검사 실패',
  backup_schema: '필수 테이블 누락',
  backup_checksum: '복원 데이터 불일치',
  source_unavailable: '출처 수집 실패',
  yield_drop: '출처 수집량 급감',
  publication: '공개 데이터 갱신 실패',
  review_unavailable: '공개 전 검증 실패',
};
const runStatus = {
  running: ['실행 중', 'warning'],
  succeeded: ['성공', 'good'],
  failed: ['실패', 'bad'],
};
const triggers = { baseline: '초기 검증', manual: '수동 실행', scheduled: '예약 실행', retry: '복구 재실행' };
const retryReasons = { http_503: '원본의 HTTP 503 응답', connection: '일시적인 연결 오류' };
const retryLabel = (run) => run.auto_retry_number ? '자동 재시도 ' + run.auto_retry_number + '회차' : triggers[run.trigger];
const timeFormat = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const dayFormat = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric' });
const jobNames = { 'contestly-server': 'Contestly 운영 DB 수집', 'contestly-production': 'Contestly 운영 수집', contestly: 'Contestly 테스트 수집', backup: 'SQLite 백업 복원' };
const isContestlyProduction = (job) => ['contestly-server', 'contestly-production'].includes(job);
const sourceNames = { thinkcontest: '씽굿', wevity: '위비티', contestkorea: '콘테스트코리아' };
const sourceStates = { success: '새 데이터 수집', cached: '기존 캐시 사용', unavailable: '수집 및 캐시 없음' };
const slotStates = { on_time: ['정시 완료', 'good'], late: ['지연 완료', 'warning'], pending: ['판정 대기', 'neutral'], failed: ['실패', 'bad'], missed: ['시작 누락', 'bad'] };
const schedulerNames = { schedule: 'GitHub 정기 예약', systemd: 'Ubuntu 5분 타이머', timer: 'Windows 5분 타이머', fallback: '보조 예약', local: '로컬 예약' };
const state = { stagingFilter: 'all', reportKey: '', dashboard: null, key: '', busy: false, sequence: 0, filter: 'all', toastTimer: null, polling: false, serverOffset: 0, seenAlerts: new Set(), alertsLoaded: false };

function escape(value) {
  return String(value ?? '').replace(/[&<>"']/g, (symbol) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[symbol]);
}

function dateTime(time) {
  return time == null ? '–' : dayFormat.format(time) + ' ' + timeFormat.format(time);
}

function spanDuration(ms) {
  if (ms == null) return '–';
  return ms < 1000 ? ms.toLocaleString('ko-KR') + 'ms' : (ms / 1000).toFixed(1) + '초';
}

function count(value) {
  return value == null ? '–' : value.toLocaleString('ko-KR') + '건';
}

function pill(label, style) {
  return '<span class="status-pill ' + style + '"><i aria-hidden="true"></i>' + escape(label) + '</span>';
}

function setNotice(message, isError = false) {
  const banner = $('notice');
  clearTimeout(state.toastTimer);
  banner.textContent = message;
  banner.classList.toggle('error', isError);
  banner.hidden = false;
  state.toastTimer = setTimeout(() => { banner.hidden = true; }, 5200);
}

async function api(path, body) {
  const response = await fetch(path, body === undefined ? { cache: 'no-store' } : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.error ?? '작업을 완료하지 못했습니다.');
    error.status = response.status;
    throw error;
  }
  return result;
}

function renderMetrics(data) {
  const last = data.runs[0];
  $('open-total').textContent = count(data.open_count);
  $('open-total').classList.toggle('is-bad', data.open_count > 0);
  $('open-note').textContent = data.open_count ? '운영자 확인 필요' : '미해결 장애 없음';
  $('nav-count').textContent = data.open_count;
  $('nav-count').hidden = data.open_count === 0;
  $('snapshot-total').textContent = count(data.snapshot?.unique_count);
  $('snapshot-time').textContent = data.snapshot ? dateTime(data.snapshot.finished_at) + ' 검증' : '검증된 데이터 없음';
  $('last-status').textContent = last ? runStatus[last.status][0] : '–';
  $('last-status').classList.toggle('is-bad', last?.status === 'failed');
  $('last-status').classList.toggle('is-good', last?.status === 'succeeded');
  $('last-time').textContent = last ? dateTime(last.started_at) + ' · ' + retryLabel(last) : '실행 대기';
  const { operations } = data;
  const next = operations.next_due_at;
  $('next-time').textContent = next ? timeFormat.format(next) : '–';
  $('next-day').textContent = next ? dayFormat.format(next) + ' · 15분 간격 · KST' : '예약 감시 준비 중';
  const source = { 'github-actions': 'GitHub Actions', systemd: 'Ubuntu 타이머', timer: 'Windows 타이머', fallback: '보조 예약', local: '로컬 서버' }[operations.source];
  $('operations-check').textContent = operations.checked_at
    ? source + ' · 최근 점검 ' + dateTime(operations.checked_at) + ' KST'
    : '아직 확인 기록이 없습니다.';
  $('operations-origins').innerHTML = [
    ['GitHub 정기 예약', operations.checks.schedule],
    ['Ubuntu 5분 타이머', operations.checks.systemd],
    ['Windows 5분 타이머', operations.checks.timer],
    ['보조 예약', operations.checks.fallback],
    ['수동 점검', operations.checks.workflow_dispatch],
    ['CI 후 자동 점검', operations.checks.workflow_run],
  ].map(([label, check]) => '<span>' + label + ' · ' + escape(check ? dateTime(check.checked_at) : '기록 없음') + '</span>').join('');
  const health = {
    healthy: [operations.heartbeat.source === 'fallback' ? '보조 예약 작동 중' : '감시 정상', 'good'],
    stale: ['감시 지연', 'bad'],
    waiting: ['첫 점검 대기', 'neutral'],
  }[operations.heartbeat.status];
  $('heartbeat-state').textContent = health[0];
  $('heartbeat-state').className = 'status-pill ' + health[1];
  $('active-input').textContent = modes[data.settings.input_mode];
  $('active-input').classList.toggle('is-bad', data.settings.input_mode !== 'healthy');
}

function renderSnapshot(data) {
  const snapshot = data.snapshot;
  $('snapshot-state').hidden = !snapshot;
  $('snapshot-list').innerHTML = snapshot
    ? '<ul>' + snapshot.records.map((record) => '<li>' + escape(record.title) + '</li>').join('') + '</ul>'
    : '<p class="empty">정상 데이터가 아직 없습니다.</p>';
  const latest = data.runs[0];
  if (!snapshot) {
    $('snapshot-foot').textContent = '최소 수집 건수를 충족하고 중복이 없어야 갱신합니다.';
  } else if (latest?.status === 'failed') {
    $('snapshot-foot').textContent = '최근 실행이 검증에 실패해 직전 정상 결과를 유지했습니다.';
  } else {
    $('snapshot-foot').textContent = '검증 기준은 고유 ID ' + data.minimum_records + '건 이상, 중복 0건입니다.';
  }
}

function detailsButton(runId, scope = 'demo') {
  return runId
    ? '<button type="button" class="button secondary compact" data-log="' + escape(runId) + '" data-log-scope="' + scope + '">로그 보기</button>'
    : '';
}

function timelineButton(id, source = 'demo') {
  return '<button type="button" class="button secondary compact" data-timeline="' + escape(id) +
    '" data-source="' + source + '">시간 이력</button>';
}

function sourceLink(url) {
  const label = url.includes('/api/operations/collection-runs/') ? '실행 기록' : '원본 로그';
  return '<a class="button secondary compact action-link" target="_blank" rel="noopener noreferrer" href="' +
    escape(url) + '">' + label + '</a>';
}

function renderIncidents(data) {
  const pending = data.pending_demo_until
    ? '<p class="empty pending">시작 신호를 기다리는 중입니다. 유예 시간이 지나면 표시됩니다.</p>'
    : '';
  const filtered = data.incidents.filter((item) => state.filter === 'all' || item.state === state.filter);
  if (!filtered.length) {
    const message = state.filter === 'all' ? '장애 기록이 없습니다. 시나리오를 실행해 감지 과정을 확인하세요.' : '선택한 상태의 장애가 없습니다.';
    $('incident-list').innerHTML = pending + '<p class="empty">' + message + '</p>';
    return;
  }

  const rows = filtered.map((item) => {
    const closed = item.state === 'resolved';
    const retryButton = closed ? '' : '<button class="button primary compact" type="button" data-retry="' + escape(item.id) + '">재실행</button>';
    const detection = (item.kind === 'missing' ? '유예 종료 후 ' : '실행 후 ') + spanDuration(item.detected_after_ms);
    const resolution = closed ? ' · ' + dateTime(item.resolved_at) + ' 해결' : '';
    const automatic = item.retry_due_at != null
      ? '<small class="incident-retry">자동 재시도 예정 ' + escape(exactTime(item.retry_due_at)) + '</small>'
      : '';
    return '<tr><td class="row-name">' + escape(incidentNames[item.kind]) + '</td><td>' +
      (closed ? pill('해결', 'good') : pill('미해결', 'bad')) + automatic +
      '</td><td class="muted-cell row-details">' + escape(dateTime(item.opened_at) + resolution) +
      '</td><td class="muted-cell row-details">' + escape(detection) + '</td><td><div class="table-actions">' +
      detailsButton(item.latest_run_id) + timelineButton(item.id) + retryButton + '</div></td></tr>';
  });
  $('incident-list').innerHTML = pending + '<table class="data-table"><thead><tr><th scope="col">장애 유형</th>' +
    '<th scope="col">상태</th><th scope="col">감지 시각 · KST</th><th scope="col">감지 지연</th><th scope="col">조치</th>' +
    '</tr></thead><tbody>' + rows.join('') + '</tbody></table>';
}

function renderRuns(data) {
  if (!data.runs.length) {
    $('run-list').innerHTML = '<p class="empty">기록된 실행이 없습니다.</p>';
    return;
  }
  const rows = data.runs.map((run) => {
    const [label, style] = runStatus[run.status];
    return '<tr><td class="row-name">' + escape(retryLabel(run)) + '</td><td>' + pill(label, style) + '</td>' +
      '<td class="muted-cell row-details">' + escape(dateTime(run.started_at)) + '</td><td>' + count(run.raw_count) +
      '</td><td>' + count(run.duplicate_count) + '</td><td><div class="table-actions">' +
      detailsButton(run.id) + '</div></td></tr>';
  });
  $('run-list').innerHTML = '<table class="data-table"><thead><tr><th scope="col">실행 방식</th><th scope="col">결과</th>' +
    '<th scope="col">시작 시각 · KST</th><th scope="col">수집 건수</th><th scope="col">중복</th><th scope="col">상세</th>' +
    '</tr></thead><tbody>' + rows.join('') + '</tbody></table>';
}

function renderStaging(data) {
  const { runs, incidents, snapshots } = data.staging;
  $('staging-summary').innerHTML = Object.entries(jobNames).map(([key, title]) => {
    const open = incidents.filter((item) => item.job === key && item.resolved_at == null).length;
    const snapshot = snapshots[key];
    const latest = snapshot ? '최근 정상 ' + dateTime(snapshot.finished_at) + ' KST' : '검증을 통과한 실행 대기';
    return '<div><strong>' + escape(title) + '</strong><p>' + escape(latest + (open ? ' · 미해결 장애 ' + count(open) : '')) + '</p></div>';
  }).join('');
  const productionSources = incidents.filter((item) => item.source_key && item.resolved_at == null &&
    (state.stagingFilter === 'all' || state.stagingFilter === item.job));
  $('source-incidents').innerHTML = productionSources.length
    ? '<ul class="alert-list">' + productionSources.map((item) => '<li><div>' +
      pill('미해결', 'bad') + '<span>' + escape(sourceNames[item.source_key] + ' · ' + incidentNames[item.failure_kind]) +
      '</span><time datetime="' + new Date(item.opened_at).toISOString() + '">' + escape(dateTime(item.opened_at)) +
      '</time></div>' + timelineButton(item.id, 'staging') + '</li>').join('') + '</ul>' : '';
  const filtered = runs.filter((run) => state.stagingFilter === 'all' || state.stagingFilter === run.job);
  if (!filtered.length) {
    $('staging-list').innerHTML = '<p class="empty">선택한 작업의 실행 기록이 없습니다.</p>';
    return;
  }
  const rows = filtered.map((run) => {
    const [label, style] = runStatus[run.status];
    const reason = run.failure_kind ? incidentNames[run.failure_kind] : '–';
    const trigger = run.trigger === 'schedule' ? '예약' : '수동';
    const production = isContestlyProduction(run.job);
    const scenario = run.collector_mode ? (run.collector_mode === 'enforce' ? 'DB 반영 검증' : 'DB 수집 관찰') :
      production ? (run.run_mode === 'verify' ? '실수집 검증' : '운영 갱신') :
      run.job === 'backup' ? (run.scenario === 'error' ? '필수 테이블 누락' : '정상 복원') : modes[run.scenario];
    const output = production ? count(run.unique_count) :
      run.job === 'backup' && run.evidence ? count(run.evidence.restored_rows) + ' 복원' : count(run.raw_count);
    const metrics = production && run.evidence
      ? '<button type="button" class="button secondary compact" data-production-run="' + escape(run.id) + '">출처별 지표</button>'
      : '';
    return '<tr><td class="row-name">' + escape(jobNames[run.job]) + '<br><small>' + trigger + ' · ' + escape(scenario) + '</small></td><td>' + pill(label, style) +
      '</td><td class="row-details muted-cell">' + escape(dateTime(run.started_at)) +
      '</td><td>' + escape(output) + '</td><td class="row-details muted-cell">' + escape(reason) +
      '</td><td><div class="table-actions">' + metrics + sourceLink(run.source_url) + '</div></td></tr>';
  });
  $('staging-list').innerHTML = '<table class="data-table"><thead><tr><th scope="col">실행 입력</th><th scope="col">결과</th>' +
    '<th scope="col">시작 시각 · KST</th><th scope="col">결과 건수</th><th scope="col">실패 원인</th><th scope="col">GitHub</th>' +
    '</tr></thead><tbody>' + rows.join('') + '</tbody></table>';
}

async function refreshPublicCollection() {
  const label = $('public-collection');
  try {
    const data = await api('/api/operations/contestly-public');
    const sources = Object.entries(data.sources).map(([key, source]) =>
      sourceNames[key] + ' ' + count(source.count) + (source.status === 'success' ? '' : ' (' + (sourceStates[source.status] ?? '미갱신') + ')'));
    label.textContent = (data.stale ? '마지막 확인 기록 · ' : '') + dateTime(data.updated_at) + ' KST · ' + sources.join(' · ');
  } catch {
    label.textContent = '공개 수집 상태를 불러오지 못했습니다.';
  }
}

function alertMessage(item) {
  const source = item.source === 'staging' ? jobNames[item.job] : '내 시연';
  const transition = item.state === 'resolved' ? '복구 검증 완료' : '장애 감지';
  return [source, sourceNames[item.source_key], transition, incidentNames[item.kind]].filter(Boolean).join(' · ');
}

function renderAlerts(data) {
  const items = data.alerts.map((item) => {
    const style = item.state === 'resolved' ? 'good' : 'bad';
    const label = item.state === 'resolved' ? '복구' : '발생';
    return '<li><div>' + pill(label, style) + '<span>' + escape(alertMessage(item)) +
      '</span><time datetime="' + new Date(item.at).toISOString() + '">' + escape(dateTime(item.at)) +
      '</time></div>' + timelineButton(item.incident_id, item.source) + '</li>';
  });
  $('alert-list').innerHTML = items.length ? '<ul class="alert-list">' + items.join('') + '</ul>' :
    '<p class="empty">아직 기록된 알림이 없습니다.</p>';
}

function renderReport(data) {
  state.reportUntil = data.until;
  $('report-period').textContent = dateTime(data.since) + ' ~ ' + dateTime(data.until) + ' KST · 예약 실행만 집계';
  const rows = data.jobs.map((job) => {
    const ratio = job.evaluated ? Math.round(1000 * job.on_time / job.evaluated) / 10 + '%' : '표본 없음';
    const basis = job.evaluated ? ratio + ' (' + job.on_time + '/' + job.evaluated + ')' : ratio;
    if (job.key === 'operations') $('operations-slo').textContent = '최근 7일 배치 정시 완료율 · ' + basis;
    const recovery = job.recovery_count ? spanDuration(job.median_recovery_ms) + ' · ' + count(job.recovery_count) : '–';
    const countBreakdown = '지연 ' + count(job.late) + ' · 실패 ' + count(job.failed) + ' · 누락 ' + count(job.missed);
    return '<tr><td class="row-name">' + escape(job.title) + '</td><td>' + escape(basis) +
      '</td><td class="row-details muted-cell">' + escape(countBreakdown) + '</td><td>' + count(job.pending) +
      '</td><td class="row-details muted-cell">' + escape(dateTime(job.latest_success_at)) + '</td><td>' + escape(recovery) +
      '</td><td><button type="button" class="button secondary compact" data-report-job="' + escape(job.key) + '">집계 근거</button></td></tr>';
  });
  $('report-list').innerHTML = '<table class="data-table"><thead><tr><th scope="col">작업</th><th scope="col">정시 성공률</th>' +
    '<th scope="col">이상 결과</th><th scope="col">판정 대기</th><th scope="col">최근 성공 · KST</th><th scope="col">복구 시간</th><th scope="col">상세</th>' +
    '</tr></thead><tbody>' + rows.join('') + '</tbody></table>';
}

function renderSlot(slot) {
  const attempts = slot.attempts.map((run) => {
    const label = run.auto_retry_number ? retryLabel(run) :
      run.attempt ? run.attempt + '회차' : (schedulerNames[run.monitor_trigger] ?? '예약 실행');
    return '<li><span>' + escape(label + ' · ' + exactTime(run.started_at) + ' ~ ' + exactTime(run.finished_at)) +
      '</span>' + pill(...runStatus[run.status]) + (run.source_url ? sourceLink(run.source_url) : detailsButton(run.id, 'operations')) + '</li>';
  }).join('');
  return '<li><strong>' + escape(exactTime(slot.expected_at)) + '</strong>' + pill(...slotStates[slot.status]) +
    '<span>마감 ' + escape(exactTime(slot.deadline_at)) + '</span>' +
    (attempts ? '<ul class="report-attempts">' + attempts + '</ul>' : '<small>시작 기록 없음</small>') + '</li>';
}

function renderRecovery(incident, scope) {
  const title = [sourceNames[incident.source_key], incidentNames[incident.kind] ?? incident.kind].filter(Boolean).join(' · ');
  return '<li><strong>' + escape(title) + '</strong><span>' +
    escape('해결 ' + exactTime(incident.resolved_at) + ' · ' + spanDuration(incident.resolved_at - incident.opened_at)) +
    '</span>' + timelineButton(incident.id, scope) + '</li>';
}

async function showReportDetails(key, category, page, until, moveFocus = false) {
  const current = { key, category, until, page };
  state.reportDetail = current;
  const detail = $('report-details');
  const list = $('report-detail-list');
  detail.hidden = false;
  if (moveFocus) detail.scrollIntoView({ block: 'nearest' });
  for (const button of detail.querySelectorAll('[data-report-category]')) {
    button.setAttribute('aria-pressed', String(button.dataset.reportCategory === category));
  }
  list.textContent = '집계 근거를 불러오는 중입니다.';
  $('report-pagination').replaceChildren();
  try {
    const query = new URLSearchParams({ category, page, until });
    const data = await api('/api/report/' + encodeURIComponent(key) + '?' + query);
    if (state.reportDetail !== current) return;
    const recovery = category === 'recoveries';
    const scope = key === 'operations' ? 'operations' : 'staging';
    $('report-details-title').textContent = data.title + ' 집계 근거';
    const rows = data.rows.map((row) => recovery ? renderRecovery(row, scope) : renderSlot(row)).join('');
    const basis = recovery ? '해결 시각 기준' : '예약 시각 기준';
    list.innerHTML = '<p class="report-foot">' + escape(basis + ' · 조회 시각 ' + exactTime(data.until) + ' KST · ' + count(data.total)) +
      '</p>' + (rows ? '<ul class="report-evidence">' + rows + '</ul>' : '<p class="empty">이 기간에 해당하는 기록이 없습니다.</p>');
    const lastPage = Math.ceil(data.total / data.page_size);
    if (lastPage > 1) {
      $('report-pagination').innerHTML =
        '<button type="button" class="button secondary compact" data-report-page="' + (page - 1) + '"' + (page <= 1 ? ' disabled' : '') + '>이전</button>' +
        '<span>' + page + ' / ' + lastPage + '</span>' +
        '<button type="button" class="button secondary compact" data-report-page="' + (page + 1) + '"' + (page >= lastPage ? ' disabled' : '') + '>다음</button>';
    }
  } catch (error) {
    if (state.reportDetail === current) list.textContent = error.message;
  }
}

function sourceMetrics(evidence) {
  return Object.entries(evidence.sources).map(([key, metric]) => {
    const comparison = metric.below_count != null ? '기준 ' + count(metric.baseline_count) + ' · ' + count(metric.below_count) + ' 미만이면 급감' :
      metric.status !== 'success' ? '실제 수집량 집계 대기' :
      metric.sample_count < 3 ? '기준 수집 중 (' + metric.sample_count + '/3회)' : '기준 수집량 10건 미만';
    const held = evidence.reviewed && evidence.blocked_sources.includes(key) ? ' · 공개 보류 판정' : '';
    return '<li><strong>' + escape(sourceNames[key]) + '</strong>' +
      pill(metric.anomaly ? '수집량 급감' : sourceStates[metric.status], metric.anomaly || metric.status !== 'success' ? 'bad' : 'good') +
      '<p>' + escape('이번 수집 ' + count(metric.fetched_count) + ' · 후보 보관 ' + count(metric.count) + ' · ' + comparison + held) + '</p></li>';
  }).join('');
}

function showProductionRun(id) {
  const run = state.dashboard?.staging.runs.find((item) => item.id === id);
  if (!run?.evidence) return;
  $('dialog-title').textContent = 'Contestly 출처별 수집';
  $('dialog-summary').textContent = exactTime(run.started_at) + ' ~ ' + exactTime(run.finished_at) + ' KST';
  $('dialog-body').innerHTML = '<ul class="log-list source-metrics">' + sourceMetrics(run.evidence) + '</ul>';
  $('run-dialog').showModal();
}

function controls() {
  const mode = state.dashboard?.settings.input_mode;
  for (const id of ['scenario-submit', 'healthy-run']) $(id).disabled = !mode || state.busy;
  $('restore-input').disabled = !mode || mode === 'healthy' || state.busy;
  $('refresh').disabled = state.busy;
  $('reset').disabled = !mode || state.busy;
  for (const button of document.querySelectorAll('button[data-retry]')) button.disabled = state.busy;
}

async function refresh() {
  const current = ++state.sequence;
  const report = api('/api/report').catch(() => null);
  let data;
  try {
    data = await api('/api/dashboard');
  } catch (error) {
    if (error.status !== 401) throw error;
    await api('/api/demo/session', {});
    data = await api('/api/dashboard');
  }
  const metrics = await report;
  if (current !== state.sequence) return;
  if (metrics) {
    const key = JSON.stringify({ ...metrics, since: Math.floor(metrics.since / 60000), until: Math.floor(metrics.until / 60000) });
    if (key !== state.reportKey) {
      state.reportKey = key;
      renderReport(metrics);
    }
  } else if (!state.reportKey) {
    $('report-list').innerHTML = '<p class="empty">리포트를 불러오지 못했습니다. 새로고침 후 다시 확인하세요.</p>';
  }
  state.dashboard = data;
  const newAlert = state.alertsLoaded ? data.alerts.find((item) => !state.seenAlerts.has(item.id)) : null;
  for (const item of data.alerts) state.seenAlerts.add(item.id);
  state.alertsLoaded = true;
  state.serverOffset = data.now - Date.now();
  const { now, ...content } = data;
  const key = JSON.stringify(content);
  if (key !== state.key) {
    const focus = document.activeElement?.dataset;
    const actionId = focus?.retry ?? focus?.log;
    const actionAttribute = focus?.retry ? 'data-retry' : 'data-log';
    state.key = key;
    renderMetrics(data);
    renderSnapshot(data);
    renderIncidents(data);
    renderRuns(data);
    renderStaging(data);
    renderAlerts(data);
    if (actionId) document.querySelector('[' + actionAttribute + '="' + CSS.escape(actionId) + '"]')?.focus({ preventScroll: true });
  }
  controls();
  return newAlert;
}

function announce(alert) {
  if (alert) setNotice(alertMessage(alert), alert.state === 'opened');
}

async function perform(action) {
  if (state.busy) return;
  state.busy = true;
  controls();
  try {
    const message = await action();
    const alert = await refresh();
    if (alert) announce(alert);
    else setNotice(message);
  } catch (error) {
    if (error.status === 401) await refresh().catch(() => {});
    setNotice(error.message, true);
  } finally {
    state.busy = false;
    controls();
  }
}

async function showLog(id, scope) {
  $('dialog-title').textContent = '실행 상세';
  const run = scope === 'operations' ? await api('/api/operations/runs/' + encodeURIComponent(id)) :
    state.dashboard?.runs.find((item) => item.id === id) ?? await api('/api/runs/' + encodeURIComponent(id));
  $('dialog-summary').textContent = retryLabel(run) + ' · ' + runStatus[run.status][0] + ' · ' +
    dateTime(run.started_at) + ' KST · ' + modes[run.input_mode];
  const duration = run.finished_at == null ? null : run.finished_at - run.started_at;
  const log = '<dl class="log-summary"><div><dt>실행 시간</dt><dd>' + spanDuration(duration) +
    '</dd></div><div><dt>수집 건수</dt><dd>' + count(run.raw_count) +
    '</dd></div><div><dt>고유 ID</dt><dd>' + count(run.unique_count) +
    '</dd></div><div><dt>중복</dt><dd>' + count(run.duplicate_count) + '</dd></div></dl>';
  const lines = run.log.map(({ level, stage, message }) => '<li class="' + escape(level) + '"><strong>' +
    escape(stage) + '</strong><p>' + escape(message) + '</p></li>');
  $('dialog-body').innerHTML = log + (lines.length ? '<ul class="log-list">' + lines.join('') + '</ul>' : '<p>실행 결과를 기다리는 중입니다.</p>');
  if (!$('run-dialog').open) $('run-dialog').showModal();
}

const timelineTimeFormat = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const exactTime = (time) => time == null ? '–' : dayFormat.format(time) + ' ' + timelineTimeFormat.format(time);

async function showTimeline(id, source) {
  const prefix = { staging: '/api/staging/incidents/', operations: '/api/operations/incidents/', demo: '/api/incidents/' }[source];
  const info = await api(prefix + encodeURIComponent(id) + '/timeline');
  const detectedIn = info.opened_at - (info.expected_at ?? info.first_started_at ?? info.opened_at);
  $('dialog-title').textContent = '장애 시간 이력';
  const context = source === 'staging' ? jobNames[info.job] : source === 'operations' ? '공용 예약' : '내 시연';
  $('dialog-summary').textContent = [incidentNames[info.kind], context, sourceNames[info.source_key], 'KST'].filter(Boolean).join(' · ');
  const timeline = [
    ['예정', info.expected_at == null ? '수동 실행' : exactTime(info.expected_at)],
    ['최초 시작', exactTime(info.first_started_at)],
    ['감지', exactTime(info.opened_at) + ' · ' + spanDuration(Math.max(0, detectedIn)) + ' 후'],
    ['복구', info.resolved_at == null ? '미해결' : exactTime(info.resolved_at) + ' · 감지 후 ' + spanDuration(info.resolved_at - info.opened_at)],
  ];
  if (source === 'demo' && (info.retry_reason || info.retry_attempts)) {
    timeline.push(['자동 재시도', info.retry_attempts + ' / 2회 완료']);
    if (info.retry_reason) timeline.push(['재시도 사유', retryReasons[info.retry_reason]]);
    if (info.retry_due_at != null) timeline.push(['다음 재시도 예정', exactTime(info.retry_due_at)]);
  }
  const rows = info.attempts.map((run) => {
    const [label, style] = runStatus[run.status];
    const production = isContestlyProduction(info.job) && run.evidence;
    const detail = production ? '통합 ' + count(run.unique_count) : run.evidence ? '복원 ' + count(run.evidence.restored_rows) +
      ' · 무결성 ' + (run.evidence.integrity_ok ? '통과' : '실패') +
      ' · 필수 테이블 ' + (run.evidence.required_tables_ok ? '통과' : '실패') +
      ' · 체크섬 ' + (run.evidence.checksum_match ? '일치' : '불일치') :
      (run.auto_retry_number ? retryLabel(run) + ' · ' : '') + '고유 ID ' + count(run.unique_count) + ' · 중복 ' + count(run.duplicate_count);
    return '<li><strong>' + escape(exactTime(run.started_at)) + '</strong>' + pill(label, style) +
      ' <span>' + escape(detail) + '</span> ' +
      (run.source_url ? sourceLink(run.source_url) : detailsButton(run.id, source)) +
      (production ? '<ul class="source-metrics">' + sourceMetrics(run.evidence) + '</ul>' : '') + '</li>';
  });
  $('dialog-body').innerHTML = '<dl class="log-summary">' + timeline.map(([label, value]) =>
    '<div><dt>' + label + '</dt><dd>' + escape(value) + '</dd></div>').join('') +
    '</dl>' + (rows.length ? '<ul class="log-list">' + rows.join('') + '</ul>' : '<p>시작 기록이 없습니다.</p>');
  $('run-dialog').showModal();
}

$('scenario-form').addEventListener('change', (event) => {
  $('scenario-description').textContent = descriptions[event.target.value] ?? '';
});
$('scenario-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const mode = new FormData(event.currentTarget).get('mode');
  perform(async () => {
    await api('/api/demo', { mode });
    return mode === 'missing' ? '시작 신호 감지를 시작했습니다.' : '시나리오 실행 이력을 기록했습니다.';
  });
});
$('healthy-run').addEventListener('click', () => perform(async () => {
  await api('/api/demo', { mode: 'healthy' });
  return '정상 입력으로 수집을 실행했습니다.';
}));
$('restore-input').addEventListener('click', () => perform(async () => {
  await api('/api/input/restore', {});
  return '정상 HTML을 복원했습니다. 장애 기록에서 재실행하세요.';
}));
$('refresh').addEventListener('click', () => {
  refreshPublicCollection();
  perform(async () => '최신 작업 상태를 불러왔습니다.');
});
$('reset').addEventListener('click', () => perform(async () => {
  await api('/api/demo/reset', {});
  state.filter = 'all';
  $('incident-filter').value = 'all';
  return '새 시연 세션을 시작했습니다.';
}));
$('staging-filter').addEventListener('change', (event) => {
  state.stagingFilter = event.target.value;
  if (state.dashboard) renderStaging(state.dashboard);
});
$('incident-filter').addEventListener('change', (event) => {
  state.filter = event.target.value;
  if (state.dashboard) renderIncidents(state.dashboard);
  controls();
});
document.addEventListener('click', (event) => {
  const button = event.target.closest('button');
  if (button?.dataset.log) showLog(button.dataset.log, button.dataset.logScope).catch((error) => setNotice(error.message, true));
  if (button?.dataset.productionRun) showProductionRun(button.dataset.productionRun);
  if (button?.dataset.reportJob) showReportDetails(button.dataset.reportJob, 'slots', 1, state.reportUntil, true);
  const report = state.reportDetail;
  if (report && button?.dataset.reportCategory) showReportDetails(report.key, button.dataset.reportCategory, 1, report.until);
  if (report && button?.dataset.reportPage) showReportDetails(report.key, report.category, Number(button.dataset.reportPage), report.until);
  if (button?.dataset.timeline) {
    showTimeline(button.dataset.timeline, button.dataset.source).catch((error) => setNotice(error.message, true));
  }
  if (button?.dataset.retry) {
    const id = button.dataset.retry;
    perform(async () => {
      await api('/api/incidents/' + encodeURIComponent(id) + '/retry', {});
      return '재실행 결과를 장애 기록에 반영했습니다.';
    });
  }
});

function selectNavigation() {
  const active = location.hash || '#overview';
  for (const link of document.querySelectorAll('.navigation a')) {
    const current = link.getAttribute('href') === active;
    link.classList.toggle('is-active', current);
    if (current) link.setAttribute('aria-current', 'location');
    else link.removeAttribute('aria-current');
  }
}
window.addEventListener('hashchange', selectNavigation);
selectNavigation();
refreshPublicCollection();
refresh().catch((error) => setNotice(error.message, true));
async function processDueDemoWork() {
  const now = Date.now() + state.serverOffset;
  const deadline = state.dashboard?.pending_demo_until;
  const retryDue = state.dashboard?.incidents.some((item) => item.retry_due_at != null && item.retry_due_at <= now);
  const missingDue = deadline != null && deadline <= now;
  if ((!missingDue && !retryDue) || state.polling || state.busy || document.hidden) return;
  state.polling = true;
  try {
    await api('/api/demo/pulse', {});
    announce(await refresh());
  } catch (error) {
    if (error.status === 401) await refresh().catch(() => {});
    setNotice(error.message, true);
  } finally {
    state.polling = false;
  }
}
setInterval(processDueDemoWork, 1000);
setInterval(() => {
  if (!document.hidden && !state.busy && !state.polling) refresh().then(announce).catch((error) => setNotice(error.message, true));
}, 30000);

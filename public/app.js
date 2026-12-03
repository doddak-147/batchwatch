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
  error: '원본 응답을 HTTP 503으로 설정해 수집 작업이 실패하는 상황을 재현합니다.',
  missing: '예정 시각에 시작 신호를 보내지 않습니다. 5초의 유예 시간 뒤 장애를 감지합니다.',
  duplicate: '같은 출처 ID가 두 번 나타나는 목록을 입력해 품질 검사에 걸리는 상황을 재현합니다.',
};
const incidentNames = {
  missing: '시작 신호 미수신',
  low_yield: '수집 건수 기준 미달',
  execution: '원본 응답 오류',
  duplicates: '중복 수집 감지',
  timeout: '실행 시간 초과',
};
const runStatus = {
  running: ['실행 중', 'warning'],
  succeeded: ['성공', 'good'],
  failed: ['실패', 'bad'],
};
const triggers = { baseline: '초기 검증', manual: '수동 실행', scheduled: '예약 실행', retry: '복구 재실행' };
const timeFormat = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const dayFormat = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric' });
const state = { dashboard: null, key: '', busy: false, sequence: 0, filter: 'all', toastTimer: null, polling: false, serverOffset: 0 };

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
  $('last-time').textContent = last ? dateTime(last.started_at) + ' · ' + triggers[last.trigger] : '실행 대기';
  const { operations } = data;
  const next = operations.next_due_at;
  $('next-time').textContent = next ? timeFormat.format(next) : '–';
  $('next-day').textContent = next ? dayFormat.format(next) + ' · 15분 간격 · KST' : '예약 감시 준비 중';
  const source = operations.source === 'github-actions' ? 'GitHub Actions' : '로컬 서버';
  $('operations-check').textContent = operations.checked_at
    ? source + ' · 마지막 확인 ' + dateTime(operations.checked_at) + ' KST'
    : '아직 확인 기록이 없습니다.';
  $('operations-runs').textContent = '예약 성공 ' + count(operations.successful_slots) + ' · 시작 누락 ' + count(operations.missed_slots);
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

function detailsButton(runId) {
  return runId
    ? '<button type="button" class="button secondary compact" data-log="' + escape(runId) + '">로그 보기</button>'
    : '';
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
    return '<tr><td class="row-name">' + escape(incidentNames[item.kind]) + '</td><td>' +
      (closed ? pill('해결', 'good') : pill('미해결', 'bad')) +
      '</td><td class="muted-cell row-details">' + escape(dateTime(item.opened_at) + resolution) +
      '</td><td class="muted-cell row-details">' + escape(detection) + '</td><td><div class="table-actions">' +
      detailsButton(item.latest_run_id) + retryButton + '</div></td></tr>';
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
    return '<tr><td class="row-name">' + escape(triggers[run.trigger]) + '</td><td>' + pill(label, style) + '</td>' +
      '<td class="muted-cell row-details">' + escape(dateTime(run.started_at)) + '</td><td>' + count(run.raw_count) +
      '</td><td>' + count(run.duplicate_count) + '</td><td><div class="table-actions">' +
      detailsButton(run.id) + '</div></td></tr>';
  });
  $('run-list').innerHTML = '<table class="data-table"><thead><tr><th scope="col">실행 방식</th><th scope="col">결과</th>' +
    '<th scope="col">시작 시각 · KST</th><th scope="col">수집 건수</th><th scope="col">중복</th><th scope="col">상세</th>' +
    '</tr></thead><tbody>' + rows.join('') + '</tbody></table>';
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
  let data;
  try {
    data = await api('/api/dashboard');
  } catch (error) {
    if (error.status !== 401) throw error;
    await api('/api/demo/session', {});
    data = await api('/api/dashboard');
  }
  if (current !== state.sequence) return;
  state.dashboard = data;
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
    if (actionId) document.querySelector('[' + actionAttribute + '="' + CSS.escape(actionId) + '"]')?.focus({ preventScroll: true });
  }
  controls();
}

async function perform(action) {
  if (state.busy) return;
  state.busy = true;
  controls();
  try {
    const message = await action();
    await refresh();
    setNotice(message);
  } catch (error) {
    if (error.status === 401) await refresh().catch(() => {});
    setNotice(error.message, true);
  } finally {
    state.busy = false;
    controls();
  }
}

async function showLog(id) {
  const run = state.dashboard?.runs.find((item) => item.id === id) ?? await api('/api/runs/' + encodeURIComponent(id));
  $('dialog-summary').textContent = triggers[run.trigger] + ' · ' + runStatus[run.status][0] + ' · ' +
    dateTime(run.started_at) + ' KST · ' + modes[run.input_mode];
  const duration = run.finished_at == null ? null : run.finished_at - run.started_at;
  const log = '<dl class="log-summary"><div><dt>실행 시간</dt><dd>' + spanDuration(duration) +
    '</dd></div><div><dt>수집 건수</dt><dd>' + count(run.raw_count) +
    '</dd></div><div><dt>고유 ID</dt><dd>' + count(run.unique_count) +
    '</dd></div><div><dt>중복</dt><dd>' + count(run.duplicate_count) + '</dd></div></dl>';
  const lines = run.log.map(({ level, stage, message }) => '<li class="' + escape(level) + '"><strong>' +
    escape(stage) + '</strong><p>' + escape(message) + '</p></li>');
  $('dialog-body').innerHTML = log + (lines.length ? '<ul class="log-list">' + lines.join('') + '</ul>' : '<p>실행 결과를 기다리는 중입니다.</p>');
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
$('refresh').addEventListener('click', () => perform(async () => '최신 작업 상태를 불러왔습니다.'));
$('reset').addEventListener('click', () => perform(async () => {
  await api('/api/demo/reset', {});
  state.filter = 'all';
  $('incident-filter').value = 'all';
  return '새 시연 세션을 시작했습니다.';
}));
$('incident-filter').addEventListener('change', (event) => {
  state.filter = event.target.value;
  if (state.dashboard) renderIncidents(state.dashboard);
  controls();
});
document.addEventListener('click', (event) => {
  const button = event.target.closest('button');
  if (button?.dataset.log) showLog(button.dataset.log).catch((error) => setNotice(error.message, true));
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
refresh().catch((error) => setNotice(error.message, true));
async function refreshExpiredSlot() {
  const deadline = state.dashboard?.pending_demo_until;
  if (!deadline || Date.now() + state.serverOffset < deadline || state.polling || state.busy || document.hidden) return;
  state.polling = true;
  try {
    await api('/api/demo/pulse', {});
    await refresh();
  } catch (error) {
    if (error.status === 401) await refresh().catch(() => {});
    setNotice(error.message, true);
  } finally {
    state.polling = false;
  }
}
setInterval(refreshExpiredSlot, 1000);
setInterval(() => {
  if (!document.hidden && !state.busy && !state.polling) refresh().catch((error) => setNotice(error.message, true));
}, 30000);

import { load } from 'cheerio/slim';

export const minimumRecords = 3;
export const fixtures = {
  healthy: '정상 HTML',
  layout: '변경된 HTML 구조',
  error: '테스트 원본 응답 오류',
  duplicate: '중복 항목이 있는 HTML',
};

const listingSelector = 'ul.list > li .tit a[href]';

export function parseContestlyListing(html) {
  const page = load(html);
  return page(listingSelector).toArray().flatMap((element) => {
    const id = new URL(page(element).attr('href'), 'https://example.invalid/').searchParams.get('ix');
    const title = page(element).text().trim();
    return id && /^\d+$/.test(id) && title ? [{ external_id: 'wevity-' + id, title }] : [];
  });
}

export function collect(mode, sources) {
  const log = [{ level: 'info', stage: '원본 읽기', message: fixtures[mode] + ' 테스트 입력을 사용합니다.' }];
  if (mode === 'error') {
    log.push({ level: 'error', stage: '원본 읽기', message: '테스트 서버가 HTTP 503을 반환했습니다.' });
    return { kind: 'execution', retryReason: 'http_503', raw: null, unique: null, duplicates: null, records: [], log };
  }

  let html = sources[mode === 'layout' ? 'layout' : 'healthy'];
  if (mode === 'duplicate') {
    html = html.replace('</ul>', '<li><div class="tit"><a href="?ix=1001">중복 테스트 항목</a></div></li></ul>');
  }

  const rows = parseContestlyListing(html);
  const records = [...new Map(rows.map((row) => [row.external_id, row])).values()];
  const duplicates = rows.length - records.length;
  log.push({ level: 'info', stage: '목록 파싱', message: '수집 목록 ' + rows.length + '건, 고유 ID ' + records.length + '개.' });

  let kind = null;
  if (records.length < minimumRecords) {
    kind = 'low_yield';
    log.push({ level: 'error', stage: '품질 검증', message: '최소 ' + minimumRecords + '건 기준 미달. 목록 선택자 ' + listingSelector + '를 확인하세요.' });
  } else if (duplicates > 0) {
    kind = 'duplicates';
    log.push({ level: 'error', stage: '품질 검증', message: '동일 출처 ID가 ' + duplicates + '건 중복되었습니다.' });
  } else {
    log.push({ level: 'success', stage: '품질 검증', message: '최소 수집 건수 충족, 중복 0건. 정상 스냅샷으로 반영했습니다.' });
  }
  if (kind) {
    log.push({ level: 'info', stage: '스냅샷 보호', message: '직전 정상 스냅샷을 유지했습니다.' });
  }

  return { kind, raw: rows.length, unique: records.length, duplicates, records, log };
}

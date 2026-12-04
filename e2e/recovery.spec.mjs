import { expect, test } from '@playwright/test';

test('takes a visitor from a data-quality incident through verified recovery and isolates visitors', async ({ page, browser }) => {
  await page.goto('/');
  const records = page.locator('#snapshot-list li');
  await expect(records).toHaveCount(6);
  const baseline = await records.allTextContents();

  await page.getByLabel('목록 구조 변경').check();
  await page.getByRole('button', { name: '시나리오 실행' }).click();
  const incident = page.locator('#incident-list').getByRole('row', { name: /수집 건수 기준 미달/ });
  await expect(incident).toContainText('미해결');
  await expect(incident).not.toContainText('자동 재시도 예정');
  await expect(records).toHaveText(baseline);

  await incident.getByRole('button', { name: '로그 보기' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('최소 3건 기준 미달');
  await dialog.getByRole('button', { name: '닫기' }).click();

  const other = await browser.newPage({ baseURL: page.url() });
  try {
    await other.goto('/');
    await expect(other.locator('#snapshot-list li')).toHaveCount(6);
    await expect(other.locator('#incident-list')).toContainText('장애 기록이 없습니다');
    const retry = await incident.getByRole('button', { name: '재실행' }).getAttribute('data-retry');
    const inaccessible = await other.request.get('/api/incidents/' + retry + '/timeline');
    expect(inaccessible.status()).toBe(404);
  } finally {
    await other.close();
  }

  await page.getByRole('button', { name: '원본 복원' }).click();
  await incident.getByRole('button', { name: '재실행' }).click();
  await expect(incident).toContainText('해결');
  await expect(incident).not.toContainText('미해결');
  await expect(records).toHaveText(baseline);
  await incident.getByRole('button', { name: '시간 이력' }).click();
  await expect(dialog).toContainText('고유 ID 6건');
  await expect(dialog).toContainText('고유 ID 0건');
});

test('recovers a temporary source error when the source is restored before the retry budget expires', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('응답 오류').check();
  await page.getByRole('button', { name: '시나리오 실행' }).click();
  const incident = page.locator('#incident-list').getByRole('row', { name: /원본 응답 오류/ });
  await expect(incident).toContainText('자동 재시도 예정');
  await page.getByRole('button', { name: '원본 복원' }).click();
  await expect(incident).not.toContainText('미해결', { timeout: 15_000 });
  await expect(incident).toContainText('해결');
  await expect(page.locator('#run-list')).toContainText(/자동 재시도 [12]회차/);
  await incident.getByRole('button', { name: '시간 이력' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('원본의 HTTP 503 응답');
  await expect(dialog).toContainText(/자동 재시도 [12]회차 · 고유 ID 6건/);
});

test('shows the separate time bases behind the same report row', async ({ page }) => {
  await page.goto('/#report');
  const row = page.locator('#report-list').getByRole('row', { name: /Contestly 운영 수집/ });
  await row.getByRole('button', { name: '집계 근거' }).click();
  const details = page.locator('#report-details');
  await expect(details.getByRole('heading')).toHaveText('Contestly 운영 수집 집계 근거');
  await expect(details).toContainText('예약 시각 기준');
  await details.getByRole('button', { name: '해결된 장애' }).click();
  await expect(details).toContainText('해결 시각 기준');
  await expect(details).toContainText('이 기간에 해당하는 기록이 없습니다');
});

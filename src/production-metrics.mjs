import { UserError } from './monitor.mjs';

export const sourceKeys = ['thinkcontest', 'wevity', 'contestkorea'];
const baselineLimit = 7;
const minimumSamples = 3;
const minimumMedian = 10;

export function validCount(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 100_000;
}

export function productionMetrics(event) {
  const { outcome, raw_count: raw, unique_count: unique, sources } = event;
  const invalid = () => new UserError(400, '운영 수집 지표를 확인해 주세요.');
  if (!['success', 'execution', 'publication', 'review_unavailable'].includes(outcome) || !sources ||
      Object.keys(sources).length !== sourceKeys.length) throw invalid();
  const metrics = {};
  for (const key of sourceKeys) {
    const { status, fetched_count, count, pages, max_pages } = sources[key] ?? {};
    if (!['success', 'cached', 'unavailable'].includes(status) || !validCount(count) ||
        (key === 'thinkcontest' ? max_pages !== null : !Number.isInteger(max_pages) || max_pages < 1 || max_pages > 100)) throw invalid();
    if (status === 'success' ? !validCount(fetched_count) || fetched_count < 1 || fetched_count > count ||
        !validCount(pages) || pages < 1 : fetched_count !== null || pages !== null) throw invalid();
    metrics[key] = { status, fetched_count, count, pages, max_pages };
  }
  const inputCount = Object.values(metrics).reduce((sum, source) => sum + source.count, 0);
  const empty = raw === null && unique === null && outcome === 'execution';
  if (!empty && (!validCount(raw) || !validCount(unique) || raw !== inputCount || unique > raw ||
      (outcome !== 'execution' && unique < 1))) throw invalid();
  return { outcome, raw, unique, sources: metrics };
}

async function sourceBaseline(db, key, metric, run) {
  if (metric.status !== 'success') return { sample_count: 0, baseline_count: null, below_count: null, anomaly: false };
  const path = '$.sources.' + key;
  const { results } = await db.prepare(
    "WITH comparable AS (SELECT started_at, json_extract(evidence_json, ?) AS count, " +
    "ROW_NUMBER() OVER (PARTITION BY run_id ORDER BY attempt DESC) AS ranking FROM staging_runs " +
    "WHERE job='contestly-production' AND run_mode='publish' AND started_at<? AND run_id<>? " +
    "AND (status='succeeded' OR (json_extract(evidence_json,'$.reviewed')=1 AND json_extract(evidence_json,'$.outcome')='success')) " +
    "AND json_extract(evidence_json, ?) IS ? AND json_extract(evidence_json, ?)='success' AND json_extract(evidence_json, ?)=0) " +
    "SELECT count FROM comparable WHERE ranking=1 ORDER BY started_at DESC LIMIT ?",
  ).bind(path + '.fetched_count', run.started_at, run.run_id, path + '.max_pages', metric.max_pages,
    path + '.status', path + '.anomaly', baselineLimit).all();
  const counts = results.map(({ count }) => count).sort((a, b) => a - b);
  const middle = Math.floor(counts.length / 2);
  const median = counts.length % 2 ? counts[middle] : (counts[middle - 1] + counts[middle]) / 2;
  const cutoff = counts.length >= minimumSamples && median >= minimumMedian ? median / 2 : null;
  return {
    sample_count: counts.length,
    baseline_count: counts.length >= minimumSamples ? median : null,
    below_count: cutoff,
    anomaly: cutoff !== null && metric.fetched_count < cutoff,
  };
}

export async function reviewProduction(db, input, run) {
  const sources = Object.fromEntries(await Promise.all(Object.entries(input.sources).map(async ([key, metric]) => [
    key, { ...metric, ...await sourceBaseline(db, key, metric, run) },
  ])));
  const blockedSources = sourceKeys.filter((key) => sources[key].status !== 'success' || sources[key].anomaly);
  return { raw: input.raw, unique: input.unique, sources, blocked_sources: blockedSources };
}

export function sameReviewedInputs(review, input) {
  const comparable = productionMetrics({
    outcome: input.outcome, sources: review.sources, raw_count: review.raw, unique_count: review.unique,
  });
  return JSON.stringify(input) === JSON.stringify(comparable);
}

export async function productionOutcome(db, input, run) {
  const review = run.review_json ? JSON.parse(run.review_json) : await reviewProduction(db, input, run);
  if (!sameReviewedInputs(review, input)) throw new UserError(409, '사전 검증한 수집 지표와 종료 지표가 다릅니다.');
  const { sources, blocked_sources } = review;
  const values = Object.values(sources);
  const kind = input.outcome !== 'success' ? input.outcome :
    values.some((item) => item.status !== 'success') ? 'source_unavailable' :
    values.some((item) => item.anomaly) ? 'yield_drop' : null;
  return {
    kind, raw: input.raw, unique: input.unique, duplicates: input.raw === null ? null : input.raw - input.unique,
    evidence: JSON.stringify({ outcome: input.outcome, sources, reviewed: Boolean(run.review_json), blocked_sources }),
  };
}

export function sameProductionEvent(run, input) {
  if (!run.evidence_json) return false;
  const { outcome, sources } = JSON.parse(run.evidence_json);
  return JSON.stringify(input) === JSON.stringify(productionMetrics({
    outcome, sources, raw_count: run.raw_count, unique_count: run.unique_count,
  }));
}

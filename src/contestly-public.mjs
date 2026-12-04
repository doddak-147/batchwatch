import { sourceKeys, validCount } from './production-metrics.mjs';
import { UserError } from './monitor.mjs';

const url = 'https://service-contest-2026-api.duckdns.org/api/collection-status';
const cacheMs = 5 * 60_000;
const statuses = ['success', 'cached', 'unavailable', 'not_refreshed'];
let snapshot;
let pending;
let nextRead = 0;

export function normalizePublicCollection(value) {
  const updated = Date.parse(value?.updated_at);
  if (!Number.isFinite(updated) || !value.sources) return null;
  const sources = {};
  for (const key of sourceKeys) {
    const data = value.sources[key];
    if (data && statuses.includes(data.status) && validCount(data.count)) {
      const success = Date.parse(data.last_success_at);
      sources[key] = { status: data.status, count: data.count, last_success_at: Number.isFinite(success) ? success : null };
    }
  }
  return Object.keys(sources).length ? { updated_at: updated, sources } : null;
}

export async function storePublicCollection(db, payload, at = Date.now()) {
  const current = normalizePublicCollection(payload);
  if (!current || current.updated_at > at + cacheMs) throw new UserError(400, '공개 수집 현황의 시각과 건수를 확인해 주세요.');
  await db.prepare(
    'INSERT INTO public_collection_cache (id, observed_at, published_at, data_json) VALUES (1, ?, ?, ?) ' +
    'ON CONFLICT(id) DO UPDATE SET observed_at=excluded.observed_at, published_at=excluded.published_at, ' +
    'data_json=excluded.data_json WHERE excluded.published_at>=published_at AND excluded.observed_at>=observed_at',
  ).bind(at, current.updated_at, JSON.stringify(current)).run();
}

export async function publicCollection(db) {
  if (!pending && Date.now() >= nextRead) {
    pending = (async () => {
      try {
        const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(4000) });
        if (!response.ok) throw new Error('Public status unavailable');
        const data = normalizePublicCollection(await response.json());
        if (!data) throw new Error('Unrecognized public status');
        snapshot = { ...data, fetched_at: Date.now(), stale: false };
        nextRead = Date.now() + cacheMs;
      } catch {
        if (snapshot) snapshot = { ...snapshot, stale: true };
        nextRead = Date.now() + 60_000;
      } finally {
        pending = undefined;
      }
    })();
  }
  await pending;
  if (snapshot && !snapshot.stale) return snapshot;
  const saved = await db.prepare('SELECT observed_at, data_json FROM public_collection_cache WHERE id=1').first();
  if (saved && (!snapshot || saved.observed_at >= snapshot.fetched_at)) {
    return { ...JSON.parse(saved.data_json), fetched_at: saved.observed_at, stale: Date.now() - saved.observed_at >= cacheMs };
  }
  return snapshot ?? null;
}

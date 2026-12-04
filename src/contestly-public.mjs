import { sourceKeys, validCount } from './production-metrics.mjs';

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

export async function publicCollection() {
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
  return snapshot ?? null;
}

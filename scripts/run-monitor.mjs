const { ACTIONS_ID_TOKEN_REQUEST_URL, ACTIONS_ID_TOKEN_REQUEST_TOKEN, BATCHWATCH_URL } = process.env;
if (!ACTIONS_ID_TOKEN_REQUEST_URL || !ACTIONS_ID_TOKEN_REQUEST_TOKEN || !BATCHWATCH_URL) {
  throw new Error('Set the site URL and grant GitHub Actions id-token: write.');
}

const site = new URL(BATCHWATCH_URL);
if (site.protocol !== 'https:') throw new Error('The monitor requires an HTTPS site URL.');
const tokenUrl = new URL(ACTIONS_ID_TOKEN_REQUEST_URL);
tokenUrl.searchParams.set('audience', site.origin);
const response = await fetch(tokenUrl, {
  headers: { Authorization: 'Bearer ' + ACTIONS_ID_TOKEN_REQUEST_TOKEN },
  redirect: 'error', signal: AbortSignal.timeout(15_000),
});
if (!response.ok) throw new Error('OIDC token request failed (HTTP ' + response.status + ').');
const { value } = await response.json();
if (!value) throw new Error('OIDC token response did not contain a token.');

const tick = await fetch(new URL('/api/monitor/tick', site), {
  method: 'POST', headers: { Authorization: 'Bearer ' + value },
  redirect: 'error', signal: AbortSignal.timeout(30_000),
});
if (!tick.ok) throw new Error('Worker rejected the monitoring request (HTTP ' + tick.status + ').');
const recorded = await tick.json();
const readback = await fetch(new URL('/api/operations', site), {
  redirect: 'error', signal: AbortSignal.timeout(15_000),
});
if (!readback.ok) throw new Error('Monitoring heartbeat could not be read back (HTTP ' + readback.status + ').');
const visible = await readback.json();
if (visible.source !== 'github-actions' || !recorded.checked_at || visible.checked_at < recorded.checked_at) {
  throw new Error('The new monitoring heartbeat was not visible after the write.');
}
console.log(JSON.stringify(visible));
